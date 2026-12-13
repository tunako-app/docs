import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

export type Parts = Record<string, Uint8Array>;

export const readZip = (bytes: Buffer): Parts => unzipSync(new Uint8Array(bytes));

export const text = (parts: Parts, name: string): string | null =>
  parts[name] ? strFromU8(parts[name]) : null;

/**
 * Writes a package back. ODF needs `mimetype` first and stored, not deflated, so a reader can sniff the type;
 * OOXML does not care about order.
 */
export function writeZip(parts: Parts): Buffer {
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {};
  if (parts.mimetype) files.mimetype = [parts.mimetype, { level: 0 }];
  for (const [name, data] of Object.entries(parts)) if (name !== 'mimetype') files[name] = data;
  return Buffer.from(zipSync(files));
}

export const put = (parts: Parts, name: string, content: string): void => {
  parts[name] = strToU8(content);
};

export const xmlEscape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const xmlUnescape = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
