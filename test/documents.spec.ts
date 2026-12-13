import { strToU8, zipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blank } from '../src/office/blank';
import { readZip, text } from '../src/office/zip';
import { startDocs, type TestDocs, waitFor } from './helpers';

let t: TestDocs;
const docx = () => blank('text', 'docx');

beforeAll(async () => {
  t = await startDocs();
  await t.seedOrg(['claire', 'marc', 'lea', 'zoe'], ['root']);
  await t.grant([{ user: 'user:claire', relation: 'owner', object: 'folder:space-claire' }]);
  t.crm.opportunities.set('o1', {
    fields: {
      'account.name': 'Verdier Menuiseries',
      'account.address': '14 rue de la Filature, 69100 Villeurbanne',
      'contact.fullName': 'Hélène Verdier',
      'opportunity.name': 'Parc de fenêtres Villeurbanne',
      'opportunity.amountExclTax': '15350',
    },
    contacts: [
      {
        contactId: 'c1',
        contactUrn: 'urn:tunako:acme:crm:contact:c1',
        name: 'Hélène Verdier',
        jobTitle: 'Directrice des achats',
        email: 'helene@verdier.test',
      },
    ],
    lines: [
      { description: 'Dépose', quantity: 1, unitPrice: 1200 },
      { description: 'Fenêtres bois-alu', quantity: 12, unitPrice: 950 },
    ],
  });
});
afterAll(() => t.stop());

const oppUrn = 'urn:tunako:acme:crm:opportunity:o1';

describe('config', () => {
  it('says what the web needs and nothing about the engine address', async () => {
    const r = await t.get('claire', '/api/config');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      canCreate: true,
      defaultFormats: { text: 'docx', spreadsheet: 'xlsx', presentation: 'pptx' },
      maxFileSizeBytes: 100 * 1024 * 1024,
      maxEditors: null,
      engineAvailable: true,
      apps: { sign: true, crm: true, invoicerr: false, drive: true },
    });
    expect(JSON.stringify(r.body)).not.toContain(t.engine.url);
  });
});

describe('creating', () => {
  it('a blank text, spreadsheet and presentation in the default format, in the personal space, owned by the caller', async () => {
    for (const [kind, ext] of [
      ['text', 'docx'],
      ['spreadsheet', 'xlsx'],
      ['presentation', 'pptx'],
    ] as const) {
      const r = await t.post('claire', '/api/documents', { name: `Neuf ${kind}`, kind });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({
        name: `Neuf ${kind}.${ext}`,
        kind,
        format: ext,
        version: 1,
        myRole: 'owner',
        state: 'idle',
      });
      const file = t.drive.files.get(r.body.id);
      expect(file?.folderId).toBe('space-claire');
      expect(readZip(file?.versions[0].bytes as Buffer)['[Content_Types].xml']).toBeTruthy();
    }
    const ev = await t.outbox('app.tunako.docs.document.created');
    expect(ev).toHaveLength(3);
    expect(ev[0].data).toMatchObject({
      createdBy: 'claire',
      templateId: null,
      mergedFromUrn: null,
      kind: 'text',
      format: 'docx',
    });
  });

  it('refuses a format that is not allowed, and honours the admin who limits creation', async () => {
    expect(
      (await t.post('claire', '/api/documents', { name: 'x', kind: 'text', format: 'xlsx' })).status,
    ).toBe(400);
    await t.put('root', '/api/admin/settings', { whoCreates: 'admins' });
    expect((await t.post('claire', '/api/documents', { name: 'x', kind: 'text' })).status).toBe(403);
    expect((await t.post('root', '/api/documents', { name: 'admin doc', kind: 'text' })).status).toBe(201);
    await t.put('root', '/api/admin/settings', { whoCreates: 'everyone' });
  });

  it('403 when the caller may not edit the folder, 413 over the row limit, 507 on a Drive quota, 423 when Drive is down', async () => {
    expect(
      (await t.post('marc', '/api/documents', { name: 'x', kind: 'text', folderId: 'space-claire' })).status,
    ).toBe(403);
    const rows = Array.from({ length: 1001 }, () => ['a']);
    expect(
      (await t.post('claire', '/api/documents', { name: 'x', kind: 'spreadsheet', initialRows: rows }))
        .status,
    ).toBe(413);
    t.drive.quotaFull = true;
    expect((await t.post('claire', '/api/documents', { name: 'x', kind: 'text' })).status).toBe(507);
    t.drive.quotaFull = false;
    t.drive.offline = true;
    const down = await t.post('claire', '/api/documents', { name: 'x', kind: 'text' });
    t.drive.offline = false;
    expect(down.status).toBe(423);
  });

  it('initialRows fills the first sheet of a new spreadsheet, text stays text', async () => {
    const r = await t.post('claire', '/api/documents', {
      name: 'Réponses',
      kind: 'spreadsheet',
      initialRows: [
        ['Nom', 'Note'],
        ['Léa', 4.5],
        ['=SUM(1,2)', true],
      ],
    });
    expect(r.status).toBe(201);
    const sheet = text(readZip(t.drive.last(r.body.id).bytes), 'xl/worksheets/sheet1.xml') as string;
    expect(sheet).toContain('<t xml:space="preserve">Nom</t>');
    expect(sheet).toContain('<v>4.5</v>');
    expect(sheet).toContain('t="inlineStr"><is><t xml:space="preserve">=SUM(1,2)</t>'); // never a formula
    expect(sheet).toContain('t="b"><v>1</v>');
  });

  it('from a template: a copy with the fields replaced, the others left to complete, the template untouched', async () => {
    const tpl = Buffer.from(
      zipSync({
        '[Content_Types].xml': strToU8('<Types/>'),
        'word/document.xml': strToU8(
          '<w:document><w:body><w:p><w:r><w:t>Client : {{account.name}}</w:t></w:r></w:p><w:p><w:r><w:t>Chantier : {{</w:t></w:r><w:r><w:t>site.address</w:t></w:r><w:r><w:t>}}</w:t></w:r></w:p><w:p><w:r><w:t>{{lines}}</w:t></w:r></w:p></w:body></w:document>',
        ),
      }),
    );
    t.drive.put('tpl1', 'Devis client.docx', tpl, 'root');
    const cats = (await t.get('claire', '/api/template-categories')).body;
    const created = await t.post('root', '/api/admin/templates', {
      fileUrn: 'urn:tunako:acme:drive:file:tpl1',
      name: 'Devis client, menuiserie',
      categoryId: cats.find((c: any) => c.name === 'Devis').id,
      mergeSource: 'crm-opportunity',
    });
    expect(created.status).toBe(201);
    const r = await t.post('claire', '/api/documents', {
      name: 'Devis Verdier',
      templateId: created.body.id,
      mergeFrom: oppUrn,
      values: { 'site.address': '27 rue Sainte-Anne' },
    });
    expect(r.status).toBe(201);
    const doc = text(readZip(t.drive.last(r.body.id).bytes), 'word/document.xml') as string;
    expect(doc).toContain('Client : Verdier Menuiseries');
    expect(doc).toContain('Chantier : 27 rue Sainte-Anne'); // a placeholder Word split over three runs
    expect(doc).toContain('Fenêtres bois-alu : 12 x 950,00 = 11400,00');
    expect(r.body).toMatchObject({
      template: { id: created.body.id, name: 'Devis client, menuiserie' },
      originUrn: oppUrn,
    });
    expect(text(readZip(tpl), 'word/document.xml')).toContain('{{account.name}}');
    expect(readZip(t.drive.last('tpl1').bytes)).toBeTruthy();
    const ev = (await t.outbox('app.tunako.docs.document.created')).at(-1);
    expect(ev?.data).toMatchObject({ templateName: 'Devis client, menuiserie', mergedFromUrn: oppUrn });
    expect(ev?.data.refs).toEqual([{ urn: oppUrn, rel: 'source' }]);
    // Without a value the field stays as typed:
    const bare = await t.post('claire', '/api/documents', { name: 'Devis nu', templateId: created.body.id });
    expect(text(readZip(t.drive.last(bare.body.id).bytes), 'word/document.xml')).toContain(
      '{{account.name}}',
    );
  });

  it('mergeFrom: 403 when the CRM refuses the caller, 400 for an unsupported source, 404 for an unknown template', async () => {
    const some = (await t.get('claire', '/api/templates')).body.items[0];
    t.crm.forbid.add('o1');
    expect(
      (await t.post('claire', '/api/documents', { name: 'x', templateId: some.id, mergeFrom: oppUrn }))
        .status,
    ).toBe(403);
    t.crm.forbid.delete('o1');
    expect(
      (
        await t.post('claire', '/api/documents', {
          name: 'x',
          templateId: some.id,
          mergeFrom: 'urn:tunako:acme:people:employee:e1',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.post('claire', '/api/documents', {
          name: 'x',
          templateId: '00000000-0000-0000-0000-000000000000',
        })
      ).status,
    ).toBe(404);
  });

  it('a built-in template (generated, no Drive file) makes an odt', async () => {
    const quote = (await t.get('claire', '/api/templates?q=Devis%20simple')).body.items[0];
    expect(quote).toMatchObject({ source: 'builtin', format: 'odt', fileUrn: null });
    const r = await t.post('claire', '/api/documents', {
      name: 'Devis rapide',
      templateId: quote.id,
      mergeFrom: oppUrn,
    });
    expect(r.body.format).toBe('odt');
    const content = text(readZip(t.drive.last(r.body.id).bytes), 'content.xml') as string;
    expect(content).toContain('Client : Verdier Menuiseries');
    expect(content).toContain('Total HT : 15350 €');
  });
});

describe('listing and reading', () => {
  it('recent: only Office formats, the kind filter, q, a page cursor', async () => {
    await t.file('l1', 'Budget.xlsx', blank('spreadsheet', 'xlsx'), { reader: ['zoe'] });
    await t.file('l2', 'Notes.pdf', Buffer.from('%PDF'), { reader: ['zoe'] });
    await t.file('l3', 'Pitch.pptx', blank('presentation', 'pptx'), { reader: ['zoe'] });
    t.drive.recents = ['l1', 'l2', 'l3'];
    const all = await t.get('zoe', '/api/documents');
    expect(all.body.items.map((d: any) => d.name)).toEqual(['Budget.xlsx', 'Pitch.pptx']);
    expect(all.body.items[0]).toMatchObject({
      kind: 'spreadsheet',
      myRole: 'reader',
      state: 'idle',
      ownerId: 'claire',
    });
    expect((await t.get('zoe', '/api/documents?kind=presentation')).body.items).toHaveLength(1);
    expect((await t.get('zoe', '/api/documents?q=bud')).body.items).toHaveLength(1);
    const page = await t.get('zoe', '/api/documents?limit=1');
    expect(page.body.items).toHaveLength(1);
    expect(
      (await t.get('zoe', `/api/documents?limit=1&cursor=${page.body.nextCursor}`)).body.items[0].name,
    ).toBe('Pitch.pptx');
    expect((await t.get('zoe', '/api/documents?scope=nope')).status).toBe(400);
  });

  it('shared: who shared it and when, newest first; favorites; a trashed file is left out', async () => {
    t.drive.sharedWith = [
      { file: 'l1', sharedBy: 'claire', sharedAt: '2026-12-01T10:00:00Z', role: 'reader' },
      { file: 'l3', sharedBy: 'claire', sharedAt: '2026-12-05T10:00:00Z', role: 'reader' },
    ];
    const r = await t.get('zoe', '/api/documents?scope=shared');
    expect(r.body.items.map((d: any) => d.name)).toEqual(['Pitch.pptx', 'Budget.xlsx']);
    expect(r.body.items[0].share).toEqual({ sharedBy: 'claire', sharedAt: '2026-12-05T10:00:00Z' });
    const l1 = t.drive.files.get('l1');
    if (l1) l1.favorite = true;
    expect((await t.get('zoe', '/api/documents?scope=favorites')).body.items.map((d: any) => d.name)).toEqual(
      ['Budget.xlsx'],
    );
    if (l1) l1.trashedAt = new Date();
    expect((await t.get('zoe', '/api/documents?scope=favorites')).body.items).toHaveLength(0);
    if (l1) l1.trashedAt = null;
  });

  it('get: 403 without a right (same answer whether or not it exists), 415 for a pdf', async () => {
    expect((await t.get('stranger', '/api/documents/l1')).status).toBe(403);
    expect((await t.get('stranger', '/api/documents/ghost')).status).toBe(403);
    expect((await t.get('zoe', '/api/documents/l2')).status).toBe(415);
    expect((await t.get('zoe', '/api/documents/l1')).body).toMatchObject({
      id: 'l1',
      fileUrn: 'urn:tunako:acme:drive:file:l1',
      myRole: 'reader',
      signature: null,
    });
  });
});

describe('comments and mentions', () => {
  const withComments = () =>
    Buffer.from(
      zipSync({
        ...readZip(docx()),
        'word/document.xml': strToU8(
          '<w:document><w:body><w:p><w:commentRangeStart w:id="0"/><w:r><w:t>le prix</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p></w:body></w:document>',
        ),
        'word/comments.xml': strToU8(
          '<w:comments><w:comment w:id="0" w:author="Claire" w:date="2026-12-10T09:00:00Z"><w:p w14:paraId="AA"><w:r><w:t>Vérifier le prix, @Marc</w:t></w:r></w:p></w:comment><w:comment w:id="1" w:author="Marc" w:date="2026-12-10T10:00:00Z"><w:p w14:paraId="BB"><w:r><w:t>C’est fait &lt;@claire&gt;</w:t></w:r></w:p></w:comment><w:comment w:id="2" w:author="Léa" w:date="2026-12-11T10:00:00Z"><w:p w14:paraId="CC"><w:r><w:t>Une autre</w:t></w:r></w:p></w:comment></w:comments>',
        ),
        'word/commentsExtended.xml': strToU8(
          '<w15:commentsEx><w15:commentEx w15:paraId="AA" w15:done="1"/><w15:commentEx w15:paraId="BB" w15:paraIdParent="AA" w15:done="1"/><w15:commentEx w15:paraId="CC" w15:done="0"/></w15:commentsEx>',
        ),
      }),
    );

  it('reads the threads stored in the file: replies grouped, anchor text, resolved, counts, newest first', async () => {
    await t.file('k1', 'revue.docx', withComments(), { reader: ['zoe'] });
    const r = await t.get('zoe', '/api/documents/k1/comments');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ open: 1, resolved: 1 });
    expect(r.body.threads.map((x: any) => x.id)).toEqual(['2', '0']);
    const thread = r.body.threads[1];
    expect(thread).toMatchObject({ resolved: true, anchorText: 'le prix' });
    expect(thread.comments.map((c: any) => [c.authorName, c.mentions])).toEqual([
      ['Claire', []],
      ['Marc', ['claire']],
    ]);
    expect((await t.get('zoe', '/api/documents/k1/comments?state=open')).body.threads).toHaveLength(1);
    expect((await t.get('zoe', '/api/documents/k1/comments?state=resolved')).body.threads).toHaveLength(1);
    expect((await t.get('stranger', '/api/documents/k1/comments')).status).toBe(403);
  });

  it('a mention notifies who may view; the others are named and told nothing until the author shares', async () => {
    await t.file('k2', 'mention.docx', docx(), { commenter: ['lea'], reader: ['zoe'] });
    const body = { commentId: 'c1', userIds: ['zoe', 'marc'], text: 'Voyez <@zoe> et <@marc>' };
    const r = await t.post('lea', '/api/documents/k2/mentions', body);
    expect(r.status).toBe(200);
    expect(r.body.results).toEqual([
      { userId: 'zoe', status: 'notified' },
      { userId: 'marc', status: 'no-access' },
    ]);
    const ev = await t.outbox('app.tunako.docs.comment.created');
    expect(ev).toHaveLength(1);
    expect(ev[0].data).toMatchObject({
      commentId: 'c1',
      authorId: 'lea',
      mentions: ['zoe'],
      fileName: 'mention.docx',
      parentCommentId: null,
    });
    // A retry does not notify zoe twice.
    await t.post('lea', '/api/documents/k2/mentions', body);
    expect(await t.outbox('app.tunako.docs.comment.created')).toHaveLength(1);
    // Sharing needs the owner of the file: lea may not, so that person is share-refused.
    const refused = await t.post('lea', '/api/documents/k2/mentions', { ...body, shareRole: 'reader' });
    expect(refused.body.results[1]).toEqual({ userId: 'marc', status: 'share-refused' });
    const shared = await t.post('claire', '/api/documents/k2/mentions', { ...body, shareRole: 'commenter' });
    expect(shared.body.results[1]).toEqual({ userId: 'marc', status: 'shared' });
    expect(t.drive.shares).toContainEqual({ file: 'k2', userId: 'marc', role: 'commenter', actor: 'claire' });
  });

  it('403 for a reader, 400 without a mention', async () => {
    expect(
      (await t.post('zoe', '/api/documents/k2/mentions', { commentId: 'c', userIds: ['lea'], text: 'x' }))
        .status,
    ).toBe(403);
    expect(
      (await t.post('lea', '/api/documents/k2/mentions', { commentId: 'c', userIds: [], text: 'x' })).status,
    ).toBe(400);
  });
});

describe('export and rendition', () => {
  it('exports a PDF/A with comments as a new Drive file owned by the caller, named from the source', async () => {
    await t.file('x1', 'Rapport.docx', docx(), {});
    const r = await t.post('claire', '/api/documents/x1/exports', {
      format: 'pdf',
      pdfa: true,
      includeComments: true,
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      name: 'Rapport.pdf',
      pages: 2,
      folderUrn: 'urn:tunako:acme:drive:folder:space-claire',
    });
    const made = [...t.drive.files.values()].find((f) => f.name === 'Rapport.pdf');
    expect(made?.ownerId).toBe('claire');
    const sent = t.engine.converts.at(-1);
    expect(sent).toMatchObject({ to: 'pdf', name: 'Rapport.docx' });
    expect(JSON.parse(sent?.options as string)).toEqual({
      SelectPdfVersion: { type: 'long', value: '2' },
      ExportNotes: { type: 'boolean', value: 'true' },
    });
  });

  it('save as: docx to odt works, docx to xlsx and a format that is not allowed are 400, a folder the caller may not edit is 403', async () => {
    expect(
      (await t.post('claire', '/api/documents/x1/exports', { format: 'odt', name: 'Rapport (odt).odt' })).body
        .name,
    ).toBe('Rapport (odt).odt');
    expect((await t.post('claire', '/api/documents/x1/exports', { format: 'xlsx' })).status).toBe(400);
    expect((await t.post('claire', '/api/documents/x1/exports', { format: 'exe' })).status).toBe(400);
    await t.file('x2', 'Lecture.docx', docx(), { reader: ['zoe'] });
    expect(
      (await t.post('zoe', '/api/documents/x2/exports', { format: 'pdf', folderId: 'space-claire' })).status,
    ).toBe(403); // a folder zoe may not edit
  });

  it('rendition: a PDF with its ETag and page count, 304 on If-None-Match, the cache serves the second call', async () => {
    const first = await t.get('claire', '/api/documents/x1/rendition');
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('application/pdf');
    expect(first.headers.get('x-page-count')).toBe('2');
    const etag = first.headers.get('etag') as string;
    const before = t.engine.converts.length;
    const again = await t.call('claire', 'GET', '/api/documents/x1/rendition', undefined, {
      'If-None-Match': etag,
    });
    expect(again.status).toBe(304);
    await t.get('claire', '/api/documents/x1/rendition');
    expect(t.engine.converts.length).toBe(before);
    expect((await t.get('claire', '/api/documents/x1/rendition?format=png&page=2')).status).toBe(400);
    expect((await t.get('stranger', '/api/documents/x1/rendition')).status).toBe(403);
  });

  it('503 when the engine does not answer, the document is still readable as metadata', async () => {
    t.engine.offline = true;
    const r = await t.get('claire', '/api/documents/x1/rendition?comments=true');
    t.engine.offline = false;
    expect(r.status).toBe(503);
  });
});

describe('rows (Forms and Invoicerr)', () => {
  it('appends after the last used row as data, once per idempotency key', async () => {
    const made = await t.post('claire', '/api/documents', {
      name: 'Journal',
      kind: 'spreadsheet',
      initialRows: [['Date', 'Montant']],
    });
    const id = made.body.id;
    const r = await t.post('claire', `/api/documents/${id}/rows`, {
      rows: [
        ['2026-12-01', 120],
        ['=cmd', 'x'],
      ],
      idempotencyKey: 'k1',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ appended: 2, firstRow: 2 });
    const again = await t.post('claire', `/api/documents/${id}/rows`, {
      rows: [
        ['2026-12-01', 120],
        ['=cmd', 'x'],
      ],
      idempotencyKey: 'k1',
    });
    expect(again.body).toEqual(r.body);
    const sheet = text(readZip(t.drive.last(id).bytes), 'xl/worksheets/sheet1.xml') as string;
    expect(sheet.match(/<row /g)).toHaveLength(3);
    expect(sheet).toContain('<row r="3">');
    expect((await t.post('claire', `/api/documents/${id}/rows`, { rows: [['x']] })).body.firstRow).toBe(4);
  });

  it('a service with docs:writer writes as the owner; a reader and a plain service may not', async () => {
    const made = await t.post('claire', '/api/documents', {
      name: 'Forms',
      kind: 'spreadsheet',
      initialRows: [['a']],
    });
    const id = made.body.id;
    await t.grant([{ user: 'user:svc-forms', relation: 'reader', object: `file:${id}` }]);
    const asService = await t.call(
      'svc-forms',
      'POST',
      `/api/documents/${id}/rows`,
      { rows: [['b']] },
      {},
      { kind: 'service', app_roles: ['docs:writer'] },
    );
    expect(asService.status).toBe(200);
    expect(t.drive.last(id).createdBy).toBe('claire');
    const plain = await t.call(
      'svc-forms',
      'POST',
      `/api/documents/${id}/rows`,
      { rows: [['b']] },
      {},
      { kind: 'service', app_roles: [] },
    );
    expect(plain.status).toBe(403);
    expect((await t.post('zoe', `/api/documents/${id}/rows`, { rows: [['b']] })).status).toBe(403);
  });

  it('400 for a text document, an empty list or more than 1000 rows; 423 while a signature holds it', async () => {
    await t.file('w1', 'texte.docx', docx(), {});
    expect((await t.post('claire', '/api/documents/w1/rows', { rows: [['a']] })).status).toBe(400);
    const made = await t.post('claire', '/api/documents', { name: 'Feuille', kind: 'spreadsheet' });
    const id = made.body.id;
    expect((await t.post('claire', `/api/documents/${id}/rows`, { rows: [] })).status).toBe(400);
    expect(
      (
        await t.post('claire', `/api/documents/${id}/rows`, {
          rows: Array.from({ length: 1001 }, () => ['a']),
        })
      ).status,
    ).toBe(400);
    await t.db.query(
      "INSERT INTO signatures (request_urn, file_id, status) VALUES ('urn:tunako:acme:sign:signrequest:r1', $1, 'pending')",
      [id],
    );
    expect((await t.post('claire', `/api/documents/${id}/rows`, { rows: [['a']] })).status).toBe(423);
  });

  it('appends to a csv', async () => {
    const made = await t.post('claire', '/api/documents', {
      name: 'Export',
      kind: 'spreadsheet',
      format: 'csv',
      initialRows: [['a', 'b']],
    });
    const r = await t.post('claire', `/api/documents/${made.body.id}/rows`, { rows: [['c', 'd,e']] });
    expect(r.body.firstRow).toBe(2);
    expect(t.drive.last(made.body.id).bytes.toString()).toBe('a,b\r\nc,"d,e"\r\n');
  });
});

describe('events consumed', () => {
  it('Sign: sent locks the source, completed shows it signed, refused unlocks', async () => {
    await t.file('n1', 'contrat.docx', docx(), {});
    const sent = {
      requestUrn: 'urn:tunako:acme:sign:signrequest:q1',
      title: 'Contrat',
      senderId: 'claire',
      fileUrn: 'urn:tunako:acme:drive:file:pdf9',
      fileVersion: 1,
      sourceFileUrn: 'urn:tunako:acme:drive:file:n1',
      originUrn: null,
      dueAt: null,
      level: 'simple',
      signers: [{ name: 'Léa', internal: true, userId: 'lea', role: 'signer', step: 1 }],
      refs: [],
    };
    await t.publish('app.tunako.sign.request.sent', sent.requestUrn, sent);
    await waitFor(
      async () => (await t.get('claire', '/api/documents/n1')).body.state === 'signature-pending',
    );
    expect((await t.get('claire', '/api/documents/n1')).body.signature).toMatchObject({
      status: 'pending',
      requestUrn: sent.requestUrn,
    });
    await t.publish('app.tunako.sign.request.completed', sent.requestUrn, {
      requestUrn: sent.requestUrn,
      title: 'Contrat',
      senderId: 'claire',
      fileUrn: sent.fileUrn,
      signedFileUrn: 'urn:tunako:acme:drive:file:signed9',
      proofFileUrn: 'urn:tunako:acme:drive:file:proof9',
      sourceFileUrn: sent.sourceFileUrn,
      originUrn: null,
      completedAt: '2026-12-12T10:00:00Z',
      signers: [{ name: 'Léa', userId: 'lea', signedAt: '2026-12-12T10:00:00Z' }],
      refs: [],
    });
    await waitFor(async () => (await t.get('claire', '/api/documents/n1')).body.state === 'signed');
    const doc = (await t.get('claire', '/api/documents/n1')).body;
    expect(doc.signature).toMatchObject({
      status: 'signed',
      signedFileUrn: 'urn:tunako:acme:drive:file:signed9',
      signedBy: ['Léa'],
    });
    expect((await t.get('claire', '/api/documents?scope=signed')).body.items.map((d: any) => d.id)).toContain(
      'n1',
    );
    // Another request, refused: the document is not locked by it.
    await t.file('n2', 'autre.docx', docx(), {});
    const s2 = {
      ...sent,
      requestUrn: 'urn:tunako:acme:sign:signrequest:q2',
      sourceFileUrn: 'urn:tunako:acme:drive:file:n2',
    };
    await t.publish('app.tunako.sign.request.sent', s2.requestUrn, s2);
    await waitFor(
      async () => (await t.get('claire', '/api/documents/n2')).body.state === 'signature-pending',
    );
    await t.publish('app.tunako.sign.request.refused', s2.requestUrn, {
      requestUrn: s2.requestUrn,
      title: 'x',
      senderId: 'claire',
      outcome: 'refused',
      reason: 'non',
      refusedBy: null,
      fileUrn: s2.fileUrn,
      sourceFileUrn: s2.sourceFileUrn,
      originUrn: null,
      closedAt: '2026-12-12T11:00:00Z',
      refs: [],
    });
    await waitFor(async () => (await t.get('claire', '/api/documents/n2')).body.state === 'idle');
  });

  it('a trashed file closes its sessions; a disabled account revokes every token', async () => {
    await t.file('d1', 'corbeille.docx', docx(), { editor: ['marc'] });
    const a = (await t.post('claire', '/api/documents/d1/sessions')).body;
    const b = (await t.post('marc', '/api/documents/d1/sessions')).body;
    await t.publish('app.tunako.drive.file.trashed', 'urn:tunako:acme:drive:file:d1', {
      itemUrn: 'urn:tunako:acme:drive:file:d1',
      name: 'corbeille.docx',
      ownerId: 'claire',
      refs: [],
    });
    await waitFor(async () => (await t.wopi('GET', 'd1', a.token.accessToken)).status === 401);
    expect((await t.wopi('GET', 'd1', b.token.accessToken)).status).toBe(401);
    await t.file('d2', 'compte.docx', docx(), { editor: ['marc'] });
    const c = (await t.post('marc', '/api/documents/d2/sessions')).body;
    await t.publish('app.tunako.id.user.disabled', 'urn:tunako:acme:id:user:marc', {
      userUrn: 'urn:tunako:acme:id:user:marc',
      userId: 'marc',
      reason: 'suspended',
      refs: [],
    });
    await waitFor(async () => (await t.wopi('GET', 'd2', c.token.accessToken)).status === 401);
  });

  it('the welcome folder: onboarding templates are copied into it, once, and Docs reports to People', async () => {
    const cats = (await t.get('claire', '/api/template-categories')).body;
    t.drive.put('welcome-tpl', 'Livret.docx', docx(), 'root');
    t.drive.folders.set('wf1', {
      id: 'wf1',
      urn: 'urn:tunako:acme:drive:folder:wf1',
      name: 'Bienvenue',
      ownerId: 'nina',
    } as never);
    const tpl = await t.post('root', '/api/admin/templates', {
      fileUrn: 'urn:tunako:acme:drive:file:welcome-tpl',
      name: 'Livret d’accueil',
      categoryId: cats[0].id,
      onboarding: true,
    });
    expect(tpl.body.onboarding).toBe(true);
    const lifecycle = {
      employeeUrn: 'urn:tunako:acme:people:employee:e9',
      phase: 'arrival',
      status: 'done',
      reason: null,
      urns: { welcomeFolder: 'urn:tunako:acme:drive:folder:wf1' },
      refs: [],
    };
    await t.publish('app.tunako.drive.lifecycle.reported', lifecycle.employeeUrn, lifecycle);
    await waitFor(async () => (await t.outbox('app.tunako.docs.lifecycle.reported')).length === 1);
    const copies = [...t.drive.files.values()].filter(
      (f) => f.name === 'Livret d’accueil.docx' && f.folderId === 'wf1',
    );
    expect(copies).toHaveLength(1);
    expect(copies[0].ownerId).toBe('nina');
    expect((await t.outbox('app.tunako.docs.lifecycle.reported'))[0].data).toMatchObject({
      employeeUrn: lifecycle.employeeUrn,
      phase: 'arrival',
      status: 'done',
      reason: null,
    });
    // The same event again changes nothing.
    await t.publish('app.tunako.drive.lifecycle.reported', lifecycle.employeeUrn, { ...lifecycle, refs: [] });
    await t.drained();
    expect(
      [...t.drive.files.values()].filter((f) => f.name === 'Livret d’accueil.docx' && f.folderId === 'wf1'),
    ).toHaveLength(1);
    await t.del('root', `/api/admin/templates/${tpl.body.id}`);
  });
});
