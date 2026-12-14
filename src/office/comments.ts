import { type Parts, readZip, text, xmlUnescape } from './zip';

export interface Thread {
  id: string;
  resolved: boolean;
  anchorText: string | null;
  location: string | null;
  comments: Array<{
    id: string;
    authorId: null;
    authorName: string;
    createdAt: string;
    text: string;
    mentions: string[];
  }>;
}

const MENTION = /<@([A-Za-z0-9_.-]+)>/g;
const plain = (xml: string) =>
  xmlUnescape(
    xml
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<\/(w:p|text:p|a:p|p:text)>/g, '\n')
      .replace(/<[^>]+>/g, ''),
  ).trim();
const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const mentions = (t: string) => [...t.matchAll(MENTION)].map((m) => m[1]);
const when = (d?: string) =>
  d && !Number.isNaN(Date.parse(d)) ? new Date(d).toISOString() : new Date(0).toISOString();

/** Group replies under their first comment. `parent` maps a comment id to the one it answers. */
function group(
  items: Array<{
    id: string;
    parent?: string;
    resolved?: boolean;
    anchor?: string;
    location?: string;
    c: Thread['comments'][number];
  }>,
): Thread[] {
  const roots = new Map<string, Thread>();
  const rootOf = (id: string, seen = new Set<string>()): string => {
    const it = items.find((i) => i.id === id);
    if (!it?.parent || seen.has(id)) return id;
    seen.add(id);
    return rootOf(it.parent, seen);
  };
  for (const it of items) {
    const rid = rootOf(it.id);
    const root = items.find((i) => i.id === rid) ?? it;
    const t = roots.get(rid) ?? {
      id: rid,
      resolved: !!root.resolved,
      anchorText: root.anchor?.slice(0, 200) || null,
      location: root.location ?? null,
      comments: [],
    };
    t.comments.push(it.c);
    roots.set(rid, t);
  }
  return [...roots.values()];
}

function docx(parts: Parts): Thread[] {
  const xml = text(parts, 'word/comments.xml');
  if (!xml) return [];
  const ext = text(parts, 'word/commentsExtended.xml') ?? '';
  const done = new Map<string, boolean>();
  const parentOfPara = new Map<string, string>();
  for (const m of ext.matchAll(/<w15:commentEx\b[^>]*>/g)) {
    const pid = attr(m[0], 'w15:paraId');
    if (!pid) continue;
    done.set(pid, attr(m[0], 'w15:done') === '1');
    const par = attr(m[0], 'w15:paraIdParent');
    if (par) parentOfPara.set(pid, par);
  }
  const doc = text(parts, 'word/document.xml') ?? '';
  const raw = [...xml.matchAll(/<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/g)].map((m) => {
    const paras = [...m[2].matchAll(/w14:paraId="([^"]+)"/g)].map((p) => p[1]);
    const id = attr(m[1], 'w:id') ?? '';
    const anchor = new RegExp(
      `<w:commentRangeStart w:id="${id}"/>([\\s\\S]*?)<w:commentRangeEnd w:id="${id}"/>`,
    ).exec(doc)?.[1];
    return {
      id,
      para: paras[paras.length - 1],
      author: attr(m[1], 'w:author') ?? '',
      date: attr(m[1], 'w:date'),
      body: plain(m[2]),
      anchor: anchor ? plain(anchor.replace(/<w:t[^>]*>/g, '').replace(/<\/w:t>/g, '')) : undefined,
    };
  });
  const idOfPara = new Map(raw.filter((r) => r.para).map((r) => [r.para as string, r.id]));
  return group(
    raw.map((r) => ({
      id: r.id,
      parent:
        r.para && parentOfPara.get(r.para) ? idOfPara.get(parentOfPara.get(r.para) as string) : undefined,
      resolved: r.para ? done.get(r.para) : false,
      anchor: r.anchor,
      c: {
        id: r.id,
        authorId: null,
        authorName: r.author,
        createdAt: when(r.date),
        text: r.body,
        mentions: mentions(r.body),
      },
    })),
  );
}

function xlsx(parts: Parts): Thread[] {
  const items: Parameters<typeof group>[0] = [];
  for (const name of Object.keys(parts).filter((n) => /^xl\/threadedComments\/[^/]+\.xml$/.test(n))) {
    for (const m of (text(parts, name) ?? '').matchAll(
      /<threadedComment\b([^>]*)>([\s\S]*?)<\/threadedComment>/g,
    )) {
      const id = attr(m[1], 'id') ?? '';
      const body = plain(/<text>([\s\S]*?)<\/text>/.exec(m[2])?.[1] ?? '');
      items.push({
        id,
        parent: attr(m[1], 'parentId'),
        resolved: attr(m[1], 'done') === '1',
        location: `Cellule ${attr(m[1], 'ref') ?? ''}`.trim(),
        c: {
          id,
          authorId: null,
          authorName: attr(m[1], 'personId') ?? '',
          createdAt: when(attr(m[1], 'dT')),
          text: body,
          mentions: mentions(body),
        },
      });
    }
  }
  if (items.length) return group(items);
  for (const name of Object.keys(parts).filter((n) => /^xl\/comments\d*\.xml$/.test(n))) {
    const xml = text(parts, name) ?? '';
    const authors = [...xml.matchAll(/<author>([\s\S]*?)<\/author>/g)].map((a) => xmlUnescape(a[1]));
    for (const m of xml.matchAll(/<comment\b([^>]*)>([\s\S]*?)<\/comment>/g)) {
      const id = `${name}:${attr(m[1], 'ref')}`;
      const body = plain(m[2].replace(/<\/t>/g, ''));
      items.push({
        id,
        location: `Cellule ${attr(m[1], 'ref')}`,
        c: {
          id,
          authorId: null,
          authorName: authors[Number(attr(m[1], 'authorId') ?? 0)] ?? '',
          createdAt: new Date(0).toISOString(),
          text: body,
          mentions: mentions(body),
        },
      });
    }
  }
  return group(items);
}

function pptx(parts: Parts): Thread[] {
  const items: Parameters<typeof group>[0] = [];
  const authors = new Map<string, string>();
  for (const m of (text(parts, 'ppt/commentAuthors.xml') ?? '').matchAll(/<p:cmAuthor\b([^>]*)\/?>/g))
    authors.set(attr(m[1], 'id') ?? '', attr(m[1], 'name') ?? '');
  for (const name of Object.keys(parts).filter((n) => /^ppt\/comments\/comment\d+\.xml$/.test(n))) {
    const slide = /comment(\d+)\.xml$/.exec(name)?.[1];
    for (const m of (text(parts, name) ?? '').matchAll(/<p:cm\b([^>]*)>([\s\S]*?)<\/p:cm>/g)) {
      const id = `${name}:${attr(m[1], 'idx')}`;
      const body = plain(/<p:text>([\s\S]*?)<\/p:text>/.exec(m[2])?.[0] ?? '');
      items.push({
        id,
        location: `Diapositive ${slide}`,
        c: {
          id,
          authorId: null,
          authorName: authors.get(attr(m[1], 'authorId') ?? '') ?? '',
          createdAt: when(attr(m[1], 'dt')),
          text: body,
          mentions: mentions(body),
        },
      });
    }
  }
  return group(items);
}

function odf(parts: Parts): Thread[] {
  const xml = text(parts, 'content.xml') ?? '';
  const items: Parameters<typeof group>[0] = [];
  for (const m of xml.matchAll(/<office:annotation\b([^>]*)>([\s\S]*?)<\/office:annotation>/g)) {
    const id = attr(m[1], 'office:name') ?? `annotation-${items.length + 1}`;
    const body = plain(m[2].replace(/<dc:(creator|date)>[\s\S]*?<\/dc:\1>/g, ''));
    items.push({
      id,
      parent: attr(m[1], 'loext:parent-name'),
      resolved: attr(m[1], 'loext:resolved') === 'true',
      c: {
        id,
        authorId: null,
        authorName: xmlUnescape(/<dc:creator>([\s\S]*?)<\/dc:creator>/.exec(m[2])?.[1] ?? ''),
        createdAt: when(/<dc:date>([\s\S]*?)<\/dc:date>/.exec(m[2])?.[1]),
        text: body,
        mentions: mentions(body),
      },
    });
  }
  return group(items);
}

/** The comment threads stored in a file, newest first. Reads the package; the engine is not involved. */
export function readComments(bytes: Buffer, ext: string): Thread[] {
  if (!['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].includes(ext)) return [];
  let parts: Parts;
  try {
    parts = readZip(bytes);
  } catch {
    return [];
  }
  const threads =
    ext === 'docx' ? docx(parts) : ext === 'xlsx' ? xlsx(parts) : ext === 'pptx' ? pptx(parts) : odf(parts);
  return threads.sort((a, b) => b.comments[0].createdAt.localeCompare(a.comments[0].createdAt));
}
