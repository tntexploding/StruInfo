import {serialize, type DefaultTreeAdapterTypes as Tree} from 'parse5';
import {projectStructuredDocument} from '../../modules/evidence/index.js';
import {
  SourceConnectorError,
  type SourceConnectorDocument,
} from '../../modules/subscriptions/index.js';
import {attr, nodes, nodeText} from './history_markup.js';
import type {WebSourceConnector} from './web_source_connector.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const releasePath = /\/press[-_]?releases?\//iu;
const policy =
  /\b(?:central bank|reserve bank|federal reserve|monetary policy|open market committee|discount rate|economic projections)\b/iu;

function readingArea(elements: Tree.Element[], attachment: boolean) {
  const area = elements.filter(
    (n) => attr(n, 'id') === 'article' || n.tagName === 'article',
  );
  if (area.length) return area.length === 1 ? area[0] : undefined;
  return (
    elements.find((n) => n.tagName === 'main') ??
    (attachment ? elements.find((n) => attr(n, 'id') === 'content') : undefined)
  );
}

async function projectArea(area: Tree.Element, base: string) {
  // Resolve footnotes against the attachment, not the release URL.
  const visit = (el: Tree.Element) => {
    el.childNodes = el.childNodes.filter(
      (child) =>
        !('tagName' in child) ||
        (child.tagName !== 'nav' &&
          !attr(child, 'class').split(/\s+/u).includes('share')),
    );
    for (const a of el.attrs) {
      if (
        !['href', 'src'].includes(a.name) ||
        !a.value ||
        !URL.canParse(a.value, base)
      )
        continue;
      const url = new URL(a.value, base);
      if (url.protocol === 'https:' && !url.username && !url.password)
        a.value = url.href;
    }
    for (const child of el.childNodes) if ('tagName' in child) visit(child);
  };
  visit(area);
  const projection = await projectStructuredDocument(
    'html',
    encoder.encode('<article>' + serialize(area) + '</article>'),
  );
  return projection.status === 'projected'
    ? projection.value.sourceUtf8
    : undefined;
}

function visibleLink(node: Tree.Element, area: Tree.Element) {
  for (
    let n: Tree.ParentNode | null = node;
    n && 'tagName' in n;
    n = n.parentNode
  ) {
    if (n === area) return true;
    if (
      ['aside', 'nav', 'footer', 'template', 'noscript', 'form'].includes(
        n.tagName,
      ) ||
      n.attrs.some((a) => a.name === 'hidden') ||
      attr(n, 'aria-hidden') === 'true' ||
      /display\s*:\s*none|visibility\s*:\s*hidden/iu.test(attr(n, 'style'))
    )
      return false;
  }
  return false;
}

function releaseAttachment(
  elements: Tree.Element[],
  area: Tree.Element,
  base: URL,
  body: string,
) {
  const title = body.slice(0, 450);
  const projections = /\beconomic projections\b/iu.test(title);
  if (
    !projections &&
    !/\bminutes of (?:the )?.{0,100}(?:committee|rate meetings?)\b/iu.test(
      title,
    )
  )
    return;
  if (!/\b(?:released?|attached|published)\b/iu.test(body)) return;
  const matches = new Map<string, URL>();
  const page = base.pathname
    .split('/')
    .pop()
    ?.replace(/\.html?$/iu, '');
  for (const link of elements) {
    if (link.tagName !== 'a' || !visibleLink(link, area)) continue;
    const label = nodeText(link).trim(),
      href = attr(link, 'href');
    if (
      !/^(?:HTML|PDF|Accessible Materials|(?:Attachment|Projections) \(PDF\))$/iu.test(
        label,
      ) ||
      !/^(?:https:\/\/|\/(?!\/)|\.\.?\/|[a-z\d_-])[\w./:-]+$/iu.test(href) ||
      !URL.canParse(href, base)
    )
      continue;
    const url = new URL(href, base);
    if (
      url.origin !== base.origin ||
      url.href === base.href ||
      url.username ||
      url.password
    )
      continue;
    const name = /^([\w-]+?)(\d{8})([\w-]*)\.(html?|pdf)$/iu.exec(
      url.pathname.split('/').pop() ?? '',
    );
    if (!name) continue;
    const [, prefix = '', date = '', suffix = '', extension = ''] = name;
    const stem = prefix + date + suffix;
    const datedRelease =
      page && stem === page + '1' && /^attachment \(pdf\)$/iu.test(label);
    if (
      !datedRelease &&
      !(projections ? /proj(?:ection|tabl)/iu : /minutes/iu).test(prefix)
    )
      continue;
    const y = date.slice(0, 4),
      day = Number(date.slice(-2));
    const d = new Date(
      y + '-' + date.slice(4, 6) + '-' + date.slice(-2) + 'T00:00:00Z',
    );
    if (!Number.isFinite(+d) || d.getUTCDate() !== day) continue;
    const month = d.toLocaleString('en-US', {month: 'long', timeZone: 'UTC'});
    if (
      !new RegExp(
        month +
          '\\s+(?:\\d{1,2}\\s*[-–—]\\s*)?0?' +
          String(day) +
          ',?\\s+' +
          y +
          '\\b',
        'iu',
      ).test(body)
    )
      continue;
    if ((extension.toLowerCase() === 'pdf') !== /PDF/iu.test(label)) continue;
    matches.set(url.href, url);
  }
  const choices = [...matches.values()];
  const preferred = choices.filter((url) => /\.html?$/iu.test(url.pathname));
  if (
    new Set(choices.map((url) => url.pathname.split('/').pop()?.split('.')[0]))
      .size !== 1
  )
    return;
  return preferred.length === 1
    ? preferred[0]
    : choices.length === 1
      ? choices[0]
      : undefined;
}

/** Only full-text preparation may follow one explicit same-origin publication.
 * Polling, ordinary web reads and attachment bodies never recurse. */
export async function supplementWebBody(
  reader: WebSourceConnector,
  doc: SourceConnectorDocument,
  snapshotId: string,
): Promise<Uint8Array> {
  if (
    !doc.rawSourceBytes ||
    doc.accessRestriction === 'paid' ||
    doc.mediaType === 'application/pdf'
  )
    return doc.sourceUtf8;
  const base = new URL(doc.canonicalUri);
  if (base.protocol !== 'https:' || !releasePath.test(base.pathname))
    return reader.episodeBody(doc);
  const elements = nodes(decoder.decode(doc.rawSourceBytes));
  const area = readingArea(elements, false);
  if (!area || !policy.test(nodeText(area))) return doc.sourceUtf8;
  const release = await projectArea(area, base.href);
  if (!release) return doc.sourceUtf8;
  const intro = decoder.decode(release);
  const link = releaseAttachment(elements, area, base, intro);
  if (!link) return release;
  const result = await reader.read(
    {
      subscriptionId: snapshotId,
      configuration: {pageUrl: link.href, additionalPaths: []},
    },
    false,
  );
  const attachment =
    result.status === 'changed' && result.documents.length === 1
      ? result.documents[0]
      : undefined;
  if (
    attachment?.canonicalUri !== link.href ||
    attachment.accessRestriction === 'paid'
  )
    throw new SourceConnectorError('connector_result_invalid');
  let content = attachment.sourceUtf8;
  if (attachment.mediaType !== 'application/pdf') {
    const article = readingArea(
      nodes(decoder.decode(attachment.rawSourceBytes)),
      true,
    );
    const cleaned = article && (await projectArea(article, link.href));
    if (!cleaned) throw new SourceConnectorError('connector_result_invalid');
    content = cleaned;
  }
  const text = decoder.decode(content);
  const meeting = /\b(?:committee,|meetings? on)\s+([a-z]+)\s+(\d{1,2})/iu.exec(
    intro,
  );
  const meetingDate =
    meeting &&
    new RegExp(
      '\\b' + (meeting[1] ?? '') + '\\s+0?' + (meeting[2] ?? '') + '\\b',
      'iu',
    );
  if (
    text.length < 500 ||
    (meetingDate && !meetingDate.test(text.slice(0, 1500))) ||
    !(/\beconomic projections\b/iu.test(intro)
      ? /\bprojections\b/iu.test(text) &&
        /\bpercent\b|%/iu.test(text) &&
        /\d+\.\d+/u.test(text)
      : /\b(?:minutes|discount and advance rates)\b/iu.test(text.slice(0, 800)))
  )
    throw new SourceConnectorError('connector_result_invalid');
  const merged = encoder.encode(
    intro.trimEnd() + '\n\n[附件原文](' + link.href + ')\n\n' + text,
  );
  if (merged.byteLength > 1024 * 1024)
    throw new SourceConnectorError('connector_too_large');
  return merged;
}
