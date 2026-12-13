import { type Parts, readZip, text } from './zip';

export interface Finding {
  kind: 'macro' | 'ole-object' | 'activex' | 'missing-font' | 'animation' | 'other';
  count: number;
  detail?: string;
}

/** The published catalogue (`GET /api/unsupported-elements`): what the engine does not reproduce, in words. */
export const UNSUPPORTED = [
  {
    kind: 'macro',
    label: 'Macros (VBA, Basic)',
    formats: ['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'],
    handling:
      'Never run. They stay in the file, inert, and the opening says they were ignored: there is no VBA at Tunako.',
  },
  {
    kind: 'ole-object',
    label: 'Embedded OLE objects',
    formats: ['docx', 'xlsx', 'pptx'],
    handling: 'Shown as a frozen picture; they cannot be edited in place.',
  },
  {
    kind: 'activex',
    label: 'ActiveX and legacy form controls',
    formats: ['docx', 'xlsx', 'pptx'],
    handling: 'Shown without interaction.',
  },
  {
    kind: 'animation',
    label: 'Slide animations',
    formats: ['pptx'],
    handling: 'Replaced by a simple transition when presenting.',
  },
  {
    kind: 'other',
    label: 'Power Query, Power Pivot, binary formats (.doc, .xls, .ppt)',
    formats: ['xlsx'],
    handling: 'Not supported; a binary format is to be converted first.',
  },
] as const;

const count = (parts: Parts, test: (name: string) => boolean) => Object.keys(parts).filter(test).length;

/** What the package holds that the engine will not reproduce. Reads names and a few markers, never changes the file. */
export function findUnsupported(bytes: Buffer, ext: string): Finding[] {
  if (!['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].includes(ext)) return [];
  let parts: Parts;
  try {
    parts = readZip(bytes);
  } catch {
    return [];
  }
  const out: Finding[] = [];
  const macros = count(parts, (n) => /vbaProject\.bin$/i.test(n) || /^(Basic|Scripts)\/.+\.xml$/i.test(n));
  if (macros)
    out.push({ kind: 'macro', count: macros, detail: `${macros} module${macros > 1 ? 's' : ''} ignored` });
  const ole = count(
    parts,
    (n) => /\/embeddings\/[^/]+\.bin$/i.test(n) || /^Object \d+\/content\.xml$/.test(n),
  );
  if (ole)
    out.push({
      kind: 'ole-object',
      count: ole,
      detail: `${ole} object${ole > 1 ? 's' : ''} shown as a picture`,
    });
  const activex = count(parts, (n) => /\/activeX\/[^/]+\.xml$/i.test(n));
  if (activex)
    out.push({
      kind: 'activex',
      count: activex,
      detail: `${activex} control${activex > 1 ? 's' : ''} without interaction`,
    });
  if (ext === 'pptx') {
    const animated = Object.keys(parts).filter(
      (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n) && /<p:timing[ >]/.test(text(parts, n) ?? ''),
    ).length;
    if (animated)
      out.push({
        kind: 'animation',
        count: animated,
        detail: `${animated} slide${animated > 1 ? 's' : ''} with animations`,
      });
  }
  return out;
}
