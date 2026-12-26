import {randomUUID} from 'node:crypto';
import {lstat, mkdir, readdir, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {RuntimeLogger} from '../../logging/structured_logger.js';
import {modelUsageScope} from './model_usage_scope.js';

export type TagFailureRecorder = (failure: {
  snapshotId: string;
  model: string;
  promptVersion: string;
  failures: {entryId: string; revision: number; detail: string}[];
  text: string;
}) => Promise<void>;

const retentionMs = 24 * 60 * 60 * 1000;
const limit = 16;
const fileName = /^\d{13}-[a-f0-9-]{36}\.json$/u;

// Only model output for public entries. Keep it outside the database, exports
// and logs. The production container's temporary directory is a tmpfs.
export class TagFailureStore {
  private readonly directory: string;
  private timer?: NodeJS.Timeout;
  private pending = Promise.resolve();
  private closed = false;

  constructor(
    workspaceId: string,
    private readonly logger: RuntimeLogger,
    root = tmpdir(),
  ) {
    this.directory = join(root, 'struinfo-tag-failures-' + workspaceId);
  }

  public readonly record: TagFailureRecorder = (failure) =>
    this.update(failure, modelUsageScope.getStore()?.taskId);

  public async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.pending;
  }

  public cleanup() {
    return this.update();
  }

  private update(failure?: Parameters<TagFailureRecorder>[0], taskId?: string) {
    this.pending = this.pending
      .then(async () => {
        if (this.closed) return;
        if (failure)
          await mkdir(this.directory, {recursive: true, mode: 0o700});
        const dir = await lstat(this.directory).catch((e: unknown) => {
          if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT'))
            throw e;
        });
        if (!dir) return;
        if (
          !dir.isDirectory() ||
          (process.getuid &&
            (dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0))
        )
          throw new Error('Unsafe diagnostic directory');
        const now = Date.now();
        const files = (await readdir(this.directory, {withFileTypes: true}))
          .filter((f) => f.isFile() && fileName.test(f.name))
          .map((f) => f.name)
          .sort()
          .reverse();
        const keep = files.filter(
          (file, i) =>
            i < (failure ? limit - 1 : limit) &&
            Number(file.slice(0, 13)) > now - retentionMs,
        );
        for (const file of files.slice(keep.length))
          await unlink(join(this.directory, file));
        if (failure) {
          const path = join(
            this.directory,
            String(now) + '-' + randomUUID() + '.json',
          );
          await writeFile(
            path,
            JSON.stringify({
              at: new Date(now).toISOString(),
              taskId,
              ...failure,
            }),
            {flag: 'wx', mode: 0o600},
          );
        }
        clearTimeout(this.timer);
        const oldest = keep.at(-1);
        if (oldest || failure) {
          const delay =
            retentionMs +
            (oldest ? Number(oldest.slice(0, 13)) : now) -
            Date.now();
          this.schedule(Math.max(1, Math.min(retentionMs, delay)));
        }
      })
      .catch(() => {
        this.logger.write('warn', 'tag_failure_cache_unavailable');
        this.schedule(60_000);
      });
    return this.pending;
  }
  private schedule(delay: number) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.cleanup();
    }, delay).unref();
  }
}
