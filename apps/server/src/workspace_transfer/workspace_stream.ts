import {createHash} from 'node:crypto';

import {
  normalizeJsonValue,
  type JsonValue,
} from '../serialization/canonical_json.js';
import type {BlobIdentity, BlobStore} from '../storage/blob_store.js';
import type {ReviewPreferences} from '../storage/review_preferences_store.js';
import {
  M1C_DOMAIN_BUNDLE_SCHEMA,
  M1C_DOMAIN_TABLES,
  normalizeRow as domainRow,
  type M1cDomainTableSnapshot,
} from './m1c_domain_bundle.js';
import {
  M1D_ENTRY_BUNDLE_SCHEMA,
  M1D_ENTRY_TABLES,
  normalizeRow as entryRow,
} from './m1d_entry_bundle.js';
import {
  M1D_ASSOCIATION_BUNDLE_SCHEMA,
  M1D_ASSOCIATION_TABLES,
  normalizeRow as associationRow,
} from './m1d_association_bundle.js';
import {
  M1E_PROCESSING_BUNDLE_SCHEMA,
  M1E_PROCESSING_TABLES,
  normalizeRow as processingRow,
} from './m1e_processing_bundle.js';
import {decodePreferences} from './personal_data_bundle.js';
import {assertNoSecretMaterial} from './workspace_bundle.js';
import type {BackupWriter} from './workspace_bundle_file_store.js';

export type M1cWorkspaceTransferErrorCode =
  | 'bundle_invalid'
  | 'bundle_not_found'
  | 'blob_unavailable'
  | 'preferences_failed'
  | 'repository_failed'
  | 'storage_failed'
  | 'workspace_mismatch'
  | 'workspace_not_empty'
  | 'workspace_not_found';

export class M1cWorkspaceTransferError extends Error {
  public readonly code: M1cWorkspaceTransferErrorCode;

  public constructor(code: M1cWorkspaceTransferErrorCode) {
    super('The personal workspace transfer operation failed.');
    this.name = 'M1cWorkspaceTransferError';
    this.code = code;
  }
}

export type PageSink = (page: {
  name: string;
  rows: readonly JsonValue[];
}) => Promise<void>;
export type PageSource = (
  consume: (page: M1cDomainTableSnapshot) => Promise<void>,
) => Promise<void>;

// A JSON array with one record per line. The last record checks the
// length and order of all preceding records against accidental corruption.
const FORMAT = 'struinfo.personal-data.v2';
const SCHEMAS = [
  M1C_DOMAIN_BUNDLE_SCHEMA,
  M1D_ENTRY_BUNDLE_SCHEMA,
  M1D_ASSOCIATION_BUNDLE_SCHEMA,
  M1E_PROCESSING_BUNDLE_SCHEMA,
];
const TABLES = [
  ...M1C_DOMAIN_TABLES.map((table) => ({table, parse: domainRow})),
  ...M1D_ENTRY_TABLES.map((table) => ({table, parse: entryRow})),
  ...M1D_ASSOCIATION_TABLES.map((table) => ({table, parse: associationRow})),
  ...M1E_PROCESSING_TABLES.map((table) => ({table, parse: processingRow})),
];
export const BACKUP_TABLE_NAMES = TABLES.map(({table}) => table.name);
const MAX_RECORD_BYTES = 128 * 1024 * 1024;
const MAX_PAGE_ROWS = 512;
const invalid = (): never => {
  throw new M1cWorkspaceTransferError('bundle_invalid');
};

export function backupTableColumns(name: string): readonly string[] {
  return (
    TABLES.find(({table}) => table.name === name)?.table.columns ?? invalid()
  );
}

class Contents {
  private index = -1;
  readonly tableCounts: Record<string, number> = {};
  readonly blobs = new Map<string, BlobIdentity>();
  constructor(private readonly workspaceId: string) {}

  page(name: string, rows: readonly JsonValue[]): M1cDomainTableSnapshot {
    if (BACKUP_TABLE_NAMES[this.index] !== name) this.index++;
    const spec = TABLES[this.index];
    if (spec?.table.name !== name || rows.length > MAX_PAGE_ROWS)
      return invalid();
    const checked = rows.map((value) => {
      const row = spec.parse(value, spec.table);
      if (row.workspace_id !== this.workspaceId) return invalid();
      assertNoSecretMaterial(row);
      if (name === 'evidence_blob') {
        const {digest, byte_length: size} = row;
        if (
          row.digest_algorithm !== 'sha256' ||
          typeof digest !== 'string' ||
          !/^[0-9a-f]{64}$/u.test(digest) ||
          typeof size !== 'number' ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          this.blobs.has(digest)
        )
          return invalid();
        this.blobs.set(digest, {algorithm: 'sha256', digest, byteLength: size});
      }
      return row;
    });
    this.tableCounts[name] = (this.tableCounts[name] ?? 0) + rows.length;
    return {name, rows: checked};
  }

  finish() {
    if (this.index !== TABLES.length - 1 || this.tableCounts.workspace !== 1)
      invalid();
    return {
      tableCounts: this.tableCounts,
      blobCount: this.tableCounts.evidence_blob ?? 0,
    };
  }
}

function checkBytes(ref: BlobIdentity, bytes: Uint8Array) {
  if (
    ref.byteLength !== bytes.byteLength ||
    createHash('sha256').update(bytes).digest('hex') !== ref.digest
  )
    invalid();
}

function checkedPreferences(value: unknown, workspaceId: string) {
  const record = normalizeJsonValue(value);
  assertNoSecretMaterial(record);
  const preferences = decodePreferences(record);
  if (preferences.workspaceId !== workspaceId) return invalid();
  return preferences;
}

export async function writeStreamedWorkspace(
  append: Parameters<BackupWriter>[0],
  workspaceId: string,
  exportedAt: string,
  preferences: Readonly<ReviewPreferences>,
  pages: (accept: PageSink) => Promise<void>,
  blobs: BlobStore,
) {
  const hash = createHash('sha256');
  const send = async (record: unknown) => {
    const line = Buffer.from(JSON.stringify(record) + ',\n');
    if (line.length > MAX_RECORD_BYTES) invalid();
    hash.update(line);
    await append(line);
  };
  const contents = new Contents(workspaceId);
  await append(Buffer.from('[\n'));
  await send([
    FORMAT,
    workspaceId,
    exportedAt,
    SCHEMAS,
    checkedPreferences(preferences, workspaceId),
  ]);
  await pages(async ({name, rows}) => {
    const page = contents.page(name, rows);
    await send([name, page.rows]);
  });
  const result = contents.finish();
  for (const ref of contents.blobs.values()) {
    let bytes: Uint8Array;
    try {
      bytes = await blobs.read(ref);
      checkBytes(ref, bytes);
    } catch {
      throw new M1cWorkspaceTransferError('blob_unavailable');
    }
    await send([
      'blob',
      ref.digest,
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
        'base64',
      ),
    ]);
  }
  await append(
    Buffer.from(JSON.stringify(['sha256', hash.digest('hex')]) + '\n]\n'),
  );
  return result;
}

// Delimit bytes before decoding UTF-8 so split code points, long records and
// truncated tails cannot be confused with complete JSON records.
async function* lines(chunks: AsyncIterable<Uint8Array>) {
  let parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      const end = newline === -1 ? bytes.length : newline + 1;
      size += end - offset;
      if (size > MAX_RECORD_BYTES) invalid();
      parts.push(bytes.subarray(offset, end));
      if (newline !== -1) {
        yield parts.length === 1
          ? (parts[0] ?? invalid())
          : Buffer.concat(parts, size);
        parts = [];
        size = 0;
      }
      offset = end;
    }
  }
  if (size !== 0) invalid();
}

export async function readStreamedWorkspace(
  chunks: AsyncIterable<Uint8Array>,
  workspaceId: string,
  target?: Readonly<{
    consume: Parameters<PageSource>[0];
    blobs: BlobStore;
    sha256: string;
  }>,
) {
  const contents = new Contents(workspaceId);
  const hash = createHash('sha256');
  const fileHash = createHash('sha256');
  let byteLength = 0;
  let exportedAt = '';
  let preferences: Readonly<ReviewPreferences> | undefined;
  let readingBlobs = false;
  let sealed = false;
  let closed = false;
  const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
  for await (const line of lines(chunks)) {
    fileHash.update(line);
    byteLength += line.length;
    if (byteLength === line.length) {
      if (!line.equals(Buffer.from('[\n'))) return invalid();
      continue;
    }
    if (closed) return invalid();
    if (sealed) {
      if (!line.equals(Buffer.from(']\n'))) return invalid();
      closed = true;
      continue;
    }
    const last = line[line.length - 2] !== 44;
    const text = decoder.decode(line.subarray(0, last ? -1 : -2));
    const record: unknown = JSON.parse(text);
    if (!Array.isArray(record) || JSON.stringify(record) !== text)
      return invalid();
    const items: unknown[] = record;
    const [name, value, data] = items;
    if (last) {
      if (
        name !== 'sha256' ||
        items.length !== 2 ||
        value !== hash.digest('hex')
      )
        return invalid();
      sealed = true;
      continue;
    }
    hash.update(line);
    if (!preferences) {
      if (
        items.length !== 5 ||
        name !== FORMAT ||
        typeof data !== 'string' ||
        !Number.isFinite(Date.parse(data)) ||
        new Date(data).toISOString() !== data ||
        JSON.stringify(items[3]) !== JSON.stringify(SCHEMAS)
      )
        return invalid();
      if (value !== workspaceId)
        throw new M1cWorkspaceTransferError('workspace_mismatch');
      preferences = checkedPreferences(items[4], workspaceId);
      exportedAt = data;
    } else if (name === 'blob') {
      readingBlobs = true;
      if (
        items.length !== 3 ||
        typeof value !== 'string' ||
        typeof data !== 'string'
      )
        return invalid();
      const ref = contents.blobs.get(value);
      if (!ref) return invalid();
      const bytes = Buffer.from(data, 'base64');
      if (bytes.toString('base64') !== data) return invalid();
      checkBytes(ref, bytes);
      contents.blobs.delete(value);
      if (target) {
        try {
          const saved = await target.blobs.put(bytes);
          if (saved.digest !== value || saved.byteLength !== ref.byteLength)
            return invalid();
        } catch {
          throw new M1cWorkspaceTransferError('blob_unavailable');
        }
      }
    } else {
      if (
        readingBlobs ||
        items.length !== 2 ||
        typeof name !== 'string' ||
        !Array.isArray(value)
      )
        return invalid();
      const page = contents.page(name, value as JsonValue[]);
      if (target) await target.consume(page);
    }
  }
  const sha256 = fileHash.digest('hex');
  if (
    !closed ||
    !preferences ||
    contents.blobs.size !== 0 ||
    (target && target.sha256 !== sha256)
  )
    return invalid();
  return {
    preferences,
    summary: {
      ...contents.finish(),
      exportedAt,
      sha256,
      byteLength,
      personalDataIncluded: true,
    },
  };
}
