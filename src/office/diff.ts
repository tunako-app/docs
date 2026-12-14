import { readZip, text, xmlUnescape } from './zip';

/** Paragraph texts of a document, in order: the unit the version comparison counts in. */
function paragraphs(bytes: Buffer, ext: string): string[] {
  if (ext === 'txt' || ext === 'csv') return bytes.toString('utf8').split(/\r?\n/);
  if (ext === 'rtf') return bytes.toString('utf8').split(/\\par\b/);
  const parts = readZip(bytes);
  const xml =
    text(
      parts,
      ext === 'docx' ? 'word/document.xml' : ext === 'pptx' ? 'ppt/slides/slide1.xml' : 'content.xml',
    ) ?? '';
  return [...xml.matchAll(/<(?:w:p|a:p|text:p)\b[^>]*>([\s\S]*?)<\/(?:w:p|a:p|text:p)>/g)]
    .map((m) => xmlUnescape(m[1].replace(/<[^>]+>/g, '')))
    .filter((p) => p.trim() !== '');
}

/** A line diff by longest common subsequence: how many paragraphs were added and removed since `old`. */
export function paragraphDiff(
  old: Buffer,
  now: Buffer,
  ext: string,
): { additions: number; deletions: number } {
  const a = paragraphs(old, ext);
  const b = paragraphs(now, ext);
  const m = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      m[i][j] = a[i] === b[j] ? m[i + 1][j + 1] + 1 : Math.max(m[i + 1][j], m[i][j + 1]);
  const common = m[0][0];
  return { additions: b.length - common, deletions: a.length - common };
}
