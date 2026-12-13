export type Kind = 'text' | 'spreadsheet' | 'presentation';

export const FORMATS: Record<Kind, readonly string[]> = {
  text: ['docx', 'odt', 'rtf', 'txt'],
  spreadsheet: ['xlsx', 'ods', 'csv'],
  presentation: ['pptx', 'odp'],
};

export const MIME: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf',
  txt: 'text/plain',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odp: 'application/vnd.oasis.opendocument.presentation',
  pdf: 'application/pdf',
};

export const extOf = (name: string): string => {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
};

export function kindOfExt(ext: string): Kind | null {
  for (const kind of Object.keys(FORMATS) as Kind[]) if (FORMATS[kind].includes(ext)) return kind;
  return null;
}

export const withoutExt = (name: string): string => {
  const e = extOf(name);
  return e && name.toLowerCase().endsWith(`.${e}`) ? name.slice(0, -(e.length + 1)) : name;
};

/** The extensions that are zip packages (OOXML and ODF): the ones whose parts Docs can read or fill. */
export const isZip = (ext: string): boolean => !['rtf', 'txt', 'csv', 'pdf'].includes(ext);
