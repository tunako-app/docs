import type { Kind } from '../formats';
import { type Parts, put, writeZip, xmlEscape } from './zip';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

const rels = (items: Array<[string, string, string]>) =>
  `${XML}<Relationships xmlns="${PKG_REL}">${items
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`)
    .join('')}</Relationships>`;

const types = (overrides: Array<[string, string]>) =>
  `${XML}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides
    .map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`)
    .join('')}</Types>`;

const OOXML = 'application/vnd.openxmlformats-officedocument';

function docx(): Buffer {
  const p: Parts = {};
  put(
    p,
    '[Content_Types].xml',
    types([['/word/document.xml', `${OOXML}.wordprocessingml.document.main+xml`]]),
  );
  put(p, '_rels/.rels', rels([['rId1', `${REL}/officeDocument`, 'word/document.xml']]));
  put(
    p,
    'word/document.xml',
    `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1417" w:bottom="1417" w:left="1417" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
  );
  return writeZip(p);
}

/** 0 is A, 25 is Z, 26 is AA. */
const colName = (n: number): string =>
  n < 0 ? '' : colName(Math.floor(n / 26) - 1) + String.fromCharCode(65 + (n % 26));

const cell = (col: number, row: number, v: string | number | boolean | null): string => {
  const ref = `${colName(col)}${row}`;
  if (v === null || v === '') return '';
  if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
  if (typeof v === 'boolean') return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`;
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(v)}</t></is></c>`;
};

export type Cell = string | number | boolean | null;

/** `<row>` elements for these values; a string is always text (a leading `=` is never a formula). */
export const rowsXml = (rows: Cell[][], firstRow = 1): string =>
  rows
    .map((r, i) => `<row r="${firstRow + i}">${r.map((v, c) => cell(c, firstRow + i, v)).join('')}</row>`)
    .join('');

function xlsx(rows: Cell[][] = []): Buffer {
  const p: Parts = {};
  put(
    p,
    '[Content_Types].xml',
    types([
      ['/xl/workbook.xml', `${OOXML}.spreadsheetml.sheet.main+xml`],
      ['/xl/worksheets/sheet1.xml', `${OOXML}.spreadsheetml.worksheet+xml`],
    ]),
  );
  put(p, '_rels/.rels', rels([['rId1', `${REL}/officeDocument`, 'xl/workbook.xml']]));
  put(
    p,
    'xl/workbook.xml',
    `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets><sheet name="Feuille 1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  put(p, 'xl/_rels/workbook.xml.rels', rels([['rId1', `${REL}/worksheet`, 'worksheets/sheet1.xml']]));
  put(
    p,
    'xl/worksheets/sheet1.xml',
    `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml(rows)}</sheetData></worksheet>`,
  );
  return writeZip(p);
}

const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const R = `xmlns:r="${REL}"`;
const GROUP =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

const THEME = `${XML}<a:theme ${A} name="Tunako"><a:themeElements><a:clrScheme name="Tunako"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2><a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="7C3AED"/></a:accent2><a:accent3><a:srgbClr val="059669"/></a:accent3><a:accent4><a:srgbClr val="D97706"/></a:accent4><a:accent5><a:srgbClr val="DC2626"/></a:accent5><a:accent6><a:srgbClr val="0891B2"/></a:accent6><a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink></a:clrScheme><a:fontScheme name="Tunako"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Tunako"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

function pptx(): Buffer {
  const p: Parts = {};
  put(
    p,
    '[Content_Types].xml',
    types([
      ['/ppt/presentation.xml', `${OOXML}.presentationml.presentation.main+xml`],
      ['/ppt/slideMasters/slideMaster1.xml', `${OOXML}.presentationml.slideMaster+xml`],
      ['/ppt/slideLayouts/slideLayout1.xml', `${OOXML}.presentationml.slideLayout+xml`],
      ['/ppt/slides/slide1.xml', `${OOXML}.presentationml.slide+xml`],
      ['/ppt/theme/theme1.xml', `${OOXML}.theme+xml`],
    ]),
  );
  put(p, '_rels/.rels', rels([['rId1', `${REL}/officeDocument`, 'ppt/presentation.xml']]));
  put(
    p,
    'ppt/presentation.xml',
    `${XML}<p:presentation ${A} ${P} ${R}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  );
  put(
    p,
    'ppt/_rels/presentation.xml.rels',
    rels([
      ['rId1', `${REL}/slideMaster`, 'slideMasters/slideMaster1.xml'],
      ['rId2', `${REL}/slide`, 'slides/slide1.xml'],
      ['rId3', `${REL}/theme`, 'theme/theme1.xml'],
    ]),
  );
  put(
    p,
    'ppt/slideMasters/slideMaster1.xml',
    `${XML}<p:sldMaster ${A} ${P} ${R}><p:cSld><p:spTree>${GROUP}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
  );
  put(
    p,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    rels([
      ['rId1', `${REL}/slideLayout`, '../slideLayouts/slideLayout1.xml'],
      ['rId2', `${REL}/theme`, '../theme/theme1.xml'],
    ]),
  );
  put(
    p,
    'ppt/slideLayouts/slideLayout1.xml',
    `${XML}<p:sldLayout ${A} ${P} ${R} type="blank"><p:cSld name="Vide"><p:spTree>${GROUP}</p:spTree></p:cSld></p:sldLayout>`,
  );
  put(
    p,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    rels([['rId1', `${REL}/slideMaster`, '../slideMasters/slideMaster1.xml']]),
  );
  put(
    p,
    'ppt/slides/slide1.xml',
    `${XML}<p:sld ${A} ${P} ${R}><p:cSld><p:spTree>${GROUP}</p:spTree></p:cSld></p:sld>`,
  );
  put(
    p,
    'ppt/slides/_rels/slide1.xml.rels',
    rels([['rId1', `${REL}/slideLayout`, '../slideLayouts/slideLayout1.xml']]),
  );
  put(p, 'ppt/theme/theme1.xml', THEME);
  return writeZip(p);
}

const ODF_NS =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.3"';

function odf(ext: 'odt' | 'ods' | 'odp'): Buffer {
  const mime = `application/vnd.oasis.opendocument.${{ odt: 'text', ods: 'spreadsheet', odp: 'presentation' }[ext]}`;
  const body = {
    odt: '<office:text><text:p/></office:text>',
    ods: '<office:spreadsheet><table:table table:name="Feuille 1"><table:table-column/><table:table-row><table:table-cell/></table:table-row></table:table></office:spreadsheet>',
    odp: '<office:presentation><draw:page draw:name="page1"/></office:presentation>',
  }[ext];
  const p: Parts = {};
  put(p, 'mimetype', mime);
  put(
    p,
    'META-INF/manifest.xml',
    `${XML}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="${mime}"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>`,
  );
  put(
    p,
    'content.xml',
    `${XML}<office:document-content ${ODF_NS}><office:body>${body}</office:body></office:document-content>`,
  );
  return writeZip(p);
}

/** An empty document of that format, made here: no engine and no template file are needed to start writing. */
export function blank(kind: Kind, ext: string, rows?: Cell[][]): Buffer {
  if (ext === 'docx') return docx();
  if (ext === 'xlsx') return xlsx(rows);
  if (ext === 'pptx') return pptx();
  if (ext === 'odt' || ext === 'ods' || ext === 'odp') return odf(ext);
  if (ext === 'rtf') return Buffer.from('{\\rtf1\\ansi\\deff0 \\par}');
  if (ext === 'csv') return Buffer.from(rows ? `${rows.map(csvLine).join('\r\n')}\r\n` : '');
  if (ext === 'txt') return Buffer.alloc(0);
  throw new Error(`no blank ${kind} in ${ext}`);
}

export const csvLine = (r: Cell[]): string =>
  r
    .map((v) =>
      v === null ? '' : /[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v),
    )
    .join(',');

/** A text document with a title and paragraphs (the built-in templates): `{{field}}` stays as typed. */
export function textDocument(ext: 'docx' | 'odt', title: string, paragraphs: string[]): Buffer {
  const esc = (s: string) => xmlEscape(s);
  if (ext === 'odt') {
    const p: Parts = {};
    const mime = 'application/vnd.oasis.opendocument.text';
    put(p, 'mimetype', mime);
    put(
      p,
      'META-INF/manifest.xml',
      `${XML}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="${mime}"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>`,
    );
    const body = `<text:h text:outline-level="1">${esc(title)}</text:h>${paragraphs.map((t) => `<text:p>${esc(t)}</text:p>`).join('')}`;
    put(
      p,
      'content.xml',
      `${XML}<office:document-content ${ODF_NS}><office:body><office:text>${body}</office:text></office:body></office:document-content>`,
    );
    return writeZip(p);
  }
  const p: Parts = {};
  put(
    p,
    '[Content_Types].xml',
    types([['/word/document.xml', `${OOXML}.wordprocessingml.document.main+xml`]]),
  );
  put(p, '_rels/.rels', rels([['rId1', `${REL}/officeDocument`, 'word/document.xml']]));
  const para = (t: string, bold = false) =>
    `<w:p><w:r>${bold ? '<w:rPr><w:b/><w:sz w:val="36"/></w:rPr>' : ''}<w:t xml:space="preserve">${esc(t)}</w:t></w:r></w:p>`;
  put(
    p,
    'word/document.xml',
    `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${para(title, true)}${paragraphs.map((t) => para(t)).join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`,
  );
  return writeZip(p);
}
