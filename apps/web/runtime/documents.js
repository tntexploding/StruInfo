import {request} from './api.js';

export const titleOf = (value) =>
  value.title ||
  value.sourceAlias ||
  value.sourceKey?.replace(/#sha256:[a-f0-9]+$/, '') ||
  value.canonicalUri ||
  '未命名文档';
export const textOf = (snapshot) =>
  snapshot.structures?.find((s) => typeof s.normalizedText === 'string')
    ?.normalizedText || '';
export async function documentPage(
  includePrivate = false,
  options = {},
  client = {request},
  signal,
) {
  const q = new URLSearchParams({
    includePrivate: String(includePrivate),
    ...Object.fromEntries(
      Object.entries(options).filter(([, v]) => v !== undefined && v !== null),
    ),
  });
  return client.request('entry-documents?' + q, undefined, 'GET', signal);
}
export async function documentList(
  includePrivate = false,
  options = {},
  client = {request},
) {
  return (await documentPage(includePrivate, options, client)).documents;
}
export async function documentRead(
  id,
  includePrivate = false,
  client = {request},
  signal,
) {
  return client.request(
    `evidence/snapshots/${encodeURIComponent(id)}?includePrivate=${includePrivate}`,
    undefined,
    'GET',
    signal,
  );
}
export function download(name, content, type = 'text/markdown;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([content], {type}));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createDocumentClient(client) {
  return {
    documentPage: (privacy, options, signal) =>
      documentPage(privacy, options, client, signal),
    documentList: (privacy, options) => documentList(privacy, options, client),
    documentRead: (id, privacy, signal) =>
      documentRead(id, privacy, client, signal),
  };
}
