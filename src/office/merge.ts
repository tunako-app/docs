import { strFromU8, strToU8 } from 'fflate';
import { type Cell, csvLine, rowsXml } from './blank';
import { type Parts, readZip, text, writeZip, xmlEscape } from './zip';

export interface Line {
  description: string;
  quantity: number;
  unitPrice: number;
  taxRatePercent?: number | null;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z][\w.]*)\s*\}\}/g;
/** A `{{field}}` Word split over several runs: braces, name, with markup in between. */
const SPLIT = /\{\{(?:<[^>]*>|[^<{}])*?\}\}/g;

/** Every placeholder name a template text uses (after healing runs). */
export function placeholders(xmlOrText: string): string[] {
  return [...new Set([...heal(xmlOrText).matchAll(PLACEHOLDER)].map((m) => m[1]))];
}

/** Word breaks `{{account.name}}` into runs when it was typed with corrections: put it back in one piece. */
const heal = (xml: string): string =>
  xml.replace(SPLIT, (m) => (m.includes('<') ? m.replace(/<[^>]*>/g, '') : m));

const money = (n: number) => n.toFixed(2).replace('.', ',');
const lineText = (l: Line) =>
  `${l.description} : ${l.quantity} x ${money(l.unitPrice)} = ${money(l.quantity * l.unitPrice)}`;

const TEXT_PARTS =
  /^(word\/(document|header\d*|footer\d*)\.xml|xl\/sharedStrings\.xml|ppt\/slides\/slide\d+\.xml|content\.xml)$/;

function fillXml(
  xml: string,
  values: Record<string, string>,
  lines: Line[] | undefined,
  isWord: boolean,
): string {
  let out = heal(xml);
  // `{{lines}}` alone in a Word paragraph becomes one paragraph per line (a table is a refinement, see README).
  if (isWord && lines?.length) {
    out = out.replace(/<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?\{\{\s*lines\s*\}\}[\s\S]*?<\/w:p>/, () =>
      lines
        .map((l) => `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(lineText(l))}</w:t></w:r></w:p>`)
        .join(''),
    );
  }
  return out.replace(PLACEHOLDER, (whole, name: string) =>
    Object.hasOwn(values, name) && values[name] !== '' ? xmlEscape(values[name]) : whole,
  );
}

/**
 * Fills a template: replaces `{{field}}` with the value when there is one, leaves it as typed otherwise (the
 * person completes it). The template file is never changed: this works on the bytes of a copy.
 */
export function fillTemplate(
  bytes: Buffer,
  ext: string,
  values: Record<string, string>,
  lines?: Line[],
): Buffer {
  if (['txt', 'csv', 'rtf'].includes(ext)) {
    const raw = bytes.toString('utf8').replace(PLACEHOLDER, (w, n: string) => (values[n] ? values[n] : w));
    return Buffer.from(raw);
  }
  const parts = readZip(bytes);
  for (const name of Object.keys(parts)) {
    if (!TEXT_PARTS.test(name)) continue;
    parts[name] = strToU8(fillXml(strFromU8(parts[name]), values, lines, name.startsWith('word/')));
  }
  return writeZip(parts);
}

/** The placeholders a template file uses, for the merge preview. */
export function templateFields(bytes: Buffer, ext: string): string[] {
  if (['txt', 'csv', 'rtf'].includes(ext)) return placeholders(bytes.toString('utf8'));
  const parts = readZip(bytes);
  return [
    ...new Set(
      Object.keys(parts)
        .filter((n) => TEXT_PARTS.test(n))
        .flatMap((n) => placeholders(strFromU8(parts[n]))),
    ),
  ];
}

const lastRow = (sheet: string): number =>
  Math.max(0, ...[...sheet.matchAll(/<row\b[^>]*\br="(\d+)"/g)].map((m) => Number(m[1])));

/** The part of the first (or named) sheet of an xlsx. */
function sheetPart(parts: Parts, sheet?: string): string | null {
  const wb = text(parts, 'xl/workbook.xml');
  const rels = text(parts, 'xl/_rels/workbook.xml.rels');
  if (!wb || !rels) return null;
  const tags = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((m) => m[0]);
  const tag = sheet ? tags.find((t) => new RegExp(`name="${xmlEscape(sheet)}"`).test(t)) : tags[0];
  const rid = tag && /r:id="([^"]+)"/.exec(tag)?.[1];
  const target = rid && new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*>`).exec(rels)?.[0];
  const t = target && /Target="([^"]+)"/.exec(target)?.[1];
  return t ? `xl/${t.replace(/^\/?(xl\/)?/, '')}` : null;
}

export class RowsError extends Error {}

/**
 * Appends rows after the last used row of a spreadsheet, as data: a string that starts with `=` stays text.
 * xlsx and csv only. Returns the new bytes and the number of the first row written.
 */
export function appendRows(
  bytes: Buffer,
  ext: string,
  rows: Cell[][],
  sheet?: string,
): { bytes: Buffer; firstRow: number } {
  if (ext === 'csv') {
    const body = bytes.toString('utf8');
    const firstRow =
      body === '' ? 1 : body.split(/\r?\n/).filter((l, i, a) => l !== '' || i < a.length - 1).length + 1;
    const sep = body === '' || body.endsWith('\n') ? '' : '\r\n';
    return { bytes: Buffer.from(`${body}${sep}${rows.map(csvLine).join('\r\n')}\r\n`), firstRow };
  }
  if (ext !== 'xlsx') throw new RowsError('rows can be appended to xlsx and csv spreadsheets');
  const parts = readZip(bytes);
  const name = sheetPart(parts, sheet);
  const xml = name ? text(parts, name) : null;
  if (!name || xml === null)
    throw new RowsError(sheet ? `unknown sheet ${sheet}` : 'no sheet in this workbook');
  const firstRow = lastRow(xml) + 1;
  const add = rowsXml(rows, firstRow);
  let next: string;
  if (/<sheetData\s*\/>/.test(xml)) next = xml.replace(/<sheetData\s*\/>/, `<sheetData>${add}</sheetData>`);
  else if (xml.includes('</sheetData>')) next = xml.replace('</sheetData>', `${add}</sheetData>`);
  else throw new RowsError('this sheet has no data area');
  parts[name] = strToU8(next);
  return { bytes: writeZip(parts), firstRow };
}
