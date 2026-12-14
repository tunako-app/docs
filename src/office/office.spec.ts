import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { decodeUtf7 } from '../wopi/utf7';
import { blank, textDocument } from './blank';
import { readComments } from './comments';
import { findUnsupported } from './compat';
import { paragraphDiff } from './diff';
import { appendRows, fillTemplate, placeholders, RowsError, templateFields } from './merge';
import { readZip, text } from './zip';

const zip = (files: Record<string, string>) =>
  Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));

describe('blank documents', () => {
  it('every package starts with the parts its reader needs; ODF keeps `mimetype` first and stored', () => {
    expect(text(readZip(blank('text', 'docx')), 'word/document.xml')).toContain('<w:body>');
    expect(text(readZip(blank('spreadsheet', 'xlsx')), 'xl/workbook.xml')).toContain('Feuille 1');
    expect(Object.keys(readZip(blank('presentation', 'pptx')))).toContain('ppt/slides/slide1.xml');
    const odt = blank('text', 'odt');
    expect(odt.subarray(30, 30 + 8).toString()).toBe('mimetype'); // first entry, name right after the local header
    expect(odt.toString('latin1')).toContain('application/vnd.oasis.opendocument.text'); // stored, not deflated
  });

  it('cells past column Z get two letters', () => {
    const row = Array.from({ length: 28 }, (_, i) => `c${i}`);
    const sheet = text(readZip(blank('spreadsheet', 'xlsx', [row])), 'xl/worksheets/sheet1.xml') as string;
    expect(sheet).toContain('r="Z1"');
    expect(sheet).toContain('r="AA1"');
    expect(sheet).toContain('r="AB1"');
  });
});

describe('merge', () => {
  it('finds a placeholder Word split over runs and fills it once, XML-escaped', () => {
    const doc = zip({
      'word/document.xml':
        '<w:p><w:r><w:t>A {{</w:t></w:r><w:r><w:rPr/><w:t>account.</w:t></w:r><w:r><w:t>name}} &amp; B</w:t></w:r></w:p>',
    });
    expect(templateFields(doc, 'docx')).toEqual(['account.name']);
    const out = fillTemplate(doc, 'docx', { 'account.name': 'Dupont <&> Fils' });
    expect(text(readZip(out), 'word/document.xml')).toBe(
      '<w:p><w:r><w:t>A Dupont &lt;&amp;&gt; Fils &amp; B</w:t></w:r></w:p>',
    );
  });

  it('leaves a field with no value, and an empty value, as typed', () => {
    const out = fillTemplate(zip({ 'content.xml': '<text:p>{{a}} {{b}} {{c}}</text:p>' }), 'odt', {
      a: 'x',
      b: '',
    });
    expect(text(readZip(out), 'content.xml')).toBe('<text:p>x {{b}} {{c}}</text:p>');
    expect(fillTemplate(Buffer.from('Bonjour {{name}}'), 'txt', { name: 'Léa' }).toString()).toBe(
      'Bonjour Léa',
    );
    expect(placeholders('{{ x.y }} and {{z}}')).toEqual(['x.y', 'z']);
  });

  it('a field value that looks like a placeholder is not expanded again', () => {
    const out = fillTemplate(zip({ 'content.xml': '<text:p>{{a}}</text:p>' }), 'odt', {
      a: '{{b}}',
      b: 'LEAK',
    });
    expect(text(readZip(out), 'content.xml')).toBe('<text:p>{{b}}</text:p>');
  });

  it('appends rows to a named sheet, after the last row, in an empty self-closed sheet too', () => {
    const wb = zip({
      'xl/workbook.xml':
        '<workbook><sheets><sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId2"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':
        '<Relationships><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="x" Target="worksheets/sheet2.xml"/></Relationships>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row r="1"><c r="A1"/></row><row r="5"><c r="A5"/></row></sheetData></worksheet>',
      'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
    });
    expect(appendRows(wb, 'xlsx', [['x']], 'A').firstRow).toBe(6);
    const b = appendRows(wb, 'xlsx', [['y']], 'B');
    expect(b.firstRow).toBe(1);
    expect(text(readZip(b.bytes), 'xl/worksheets/sheet2.xml')).toContain('<row r="1">');
    expect(() => appendRows(wb, 'xlsx', [['x']], 'Nope')).toThrow(RowsError);
    expect(() => appendRows(blank('text', 'docx'), 'docx', [['x']])).toThrow(RowsError);
  });
});

describe('compatibility findings', () => {
  it('macros, OLE objects, ActiveX controls and animated slides are listed; a clean file has none; the file is never changed', () => {
    const pptx = zip({
      'ppt/vbaProject.bin': 'x',
      'ppt/embeddings/oleObject1.bin': 'x',
      'ppt/embeddings/oleObject2.bin': 'x',
      'ppt/activeX/activeX1.xml': '<x/>',
      'ppt/slides/slide1.xml': '<p:sld><p:timing></p:timing></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld/>',
    });
    expect(findUnsupported(pptx, 'pptx').map((f) => [f.kind, f.count])).toEqual([
      ['macro', 1],
      ['ole-object', 2],
      ['activex', 1],
      ['animation', 1],
    ]);
    expect(findUnsupported(blank('text', 'docx'), 'docx')).toEqual([]);
    expect(findUnsupported(Buffer.from('not a zip'), 'docx')).toEqual([]);
    expect(findUnsupported(Buffer.from('x'), 'txt')).toEqual([]);
  });
});

describe('comments of other formats', () => {
  it('xlsx legacy comments with the cell as location, threaded comments with replies and done', () => {
    const legacy = zip({
      'xl/comments1.xml':
        '<comments><authors><author>Léa</author></authors><commentList><comment ref="B12" authorId="0"><text><r><t>Vérifier</t></r></text></comment></commentList></comments>',
    });
    expect(readComments(legacy, 'xlsx')[0]).toMatchObject({
      location: 'Cellule B12',
      comments: [{ authorName: 'Léa', text: 'Vérifier' }],
    });
    const threaded = zip({
      'xl/threadedComments/threadedComment1.xml':
        '<ThreadedComments><threadedComment ref="A1" dT="2026-12-01T10:00:00Z" personId="p1" id="t1" done="1"><text>Question</text></threadedComment><threadedComment ref="A1" dT="2026-12-01T11:00:00Z" personId="p2" id="t2" parentId="t1"><text>Réponse</text></threadedComment></ThreadedComments>',
    });
    const [th] = readComments(threaded, 'xlsx');
    expect(th).toMatchObject({ id: 't1', resolved: true, location: 'Cellule A1' });
    expect(th.comments.map((c) => c.text)).toEqual(['Question', 'Réponse']);
  });

  it('odt annotations and pptx comments', () => {
    const odt = zip({
      'content.xml':
        '<office:annotation office:name="a1" loext:resolved="true"><dc:creator>Marc</dc:creator><dc:date>2026-12-01T10:00:00</dc:date><text:p>À revoir</text:p></office:annotation>',
    });
    expect(readComments(odt, 'odt')[0]).toMatchObject({
      resolved: true,
      comments: [{ authorName: 'Marc', text: 'À revoir' }],
    });
    const pptx = zip({
      'ppt/commentAuthors.xml': '<p:cmAuthorLst><p:cmAuthor id="0" name="Claire"/></p:cmAuthorLst>',
      'ppt/comments/comment3.xml':
        '<p:cmLst><p:cm authorId="0" dt="2026-12-01T10:00:00Z" idx="1"><p:text>Trop long</p:text></p:cm></p:cmLst>',
    });
    expect(readComments(pptx, 'pptx')[0]).toMatchObject({
      location: 'Diapositive 3',
      comments: [{ authorName: 'Claire', text: 'Trop long' }],
    });
    expect(readComments(Buffer.from('x'), 'docx')).toEqual([]);
  });
});

describe('small helpers', () => {
  it('counts the paragraphs added and removed between two versions', () => {
    const a = textDocument('odt', 'T', ['un', 'deux', 'trois']);
    const b = textDocument('odt', 'T', ['un', 'trois', 'quatre', 'cinq']);
    expect(paragraphDiff(a, b, 'odt')).toEqual({ additions: 2, deletions: 1 });
  });

  it('decodes the UTF-7 names WOPI sends', () => {
    expect(decodeUtf7('Devis +AOk-t+AOk- +- plus')).toBe('Devis été + plus');
    expect(decodeUtf7('plain')).toBe('plain');
  });
});
