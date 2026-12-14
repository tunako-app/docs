import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { linesOfDocx } from '../src/invoice.service';
import { blank } from '../src/office/blank';
import { startDocs, type TestDocs } from './helpers';

let t: TestDocs;
const docx = () => blank('text', 'docx');

beforeAll(async () => {
  t = await startDocs();
  await t.seedOrg(['claire', 'marc', 'zoe'], ['root']);
  await t.grant([{ user: 'user:claire', relation: 'owner', object: 'folder:space-claire' }]);
  t.crm.opportunities.set('o1', {
    fields: { 'account.name': 'Verdier Menuiseries', 'account.address': '14 rue de la Filature' },
    contacts: [
      {
        contactId: 'c1',
        contactUrn: 'urn:tunako:acme:crm:contact:c1',
        name: 'Hélène Verdier',
        jobTitle: 'Directrice des achats',
        email: 'helene@verdier.test',
      },
    ],
  });
});
afterAll(() => t.stop());

async function fromOpportunity(name: string) {
  t.crm.opportunities.get('o1');
  const tpl = (await t.get('claire', '/api/templates?q=Devis%20simple')).body.items[0];
  const r = await t.post('claire', '/api/documents', {
    name,
    templateId: tpl.id,
    mergeFrom: 'urn:tunako:acme:crm:opportunity:o1',
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
}

describe('send for signature', () => {
  it('the preview proposes the CRM contacts and the caller, and names the PDF', async () => {
    const id = await fromOpportunity('Devis Verdier');
    const r = await t.get('claire', `/api/documents/${id}/signature-preview`);
    expect(r.status).toBe(200);
    expect(r.body.pdfName).toBe('Devis Verdier, pour signature.pdf');
    expect(r.body.originUrn).toBe('urn:tunako:acme:crm:opportunity:o1');
    expect(r.body.proposedSigners).toEqual([
      {
        userId: null,
        name: 'Hélène Verdier',
        email: 'helene@verdier.test',
        sourceUrn: 'urn:tunako:acme:crm:contact:c1',
        title: 'Directrice des achats',
        role: 'signer',
        internal: false,
        origin: 'crm',
      },
      {
        userId: 'claire',
        name: 'Claire',
        email: null,
        sourceUrn: null,
        role: 'signer',
        internal: true,
        origin: 'you',
      },
    ]);
  });

  it('without Sign the proposal is empty and the send is 422', async () => {
    const off = await startDocs({ apps: ['id', 'home', 'drive', 'docs'] });
    try {
      await off.seedOrg(['claire']);
      await off.file('a1', 'a.docx', docx(), {});
      expect((await off.get('claire', '/api/documents/a1/signature-preview')).body.proposedSigners).toEqual(
        [],
      );
      expect((await off.post('claire', '/api/documents/a1/signature-requests')).status).toBe(422);
      expect((await off.get('claire', '/api/config')).body.apps.sign).toBe(false);
    } finally {
      await off.stop();
    }
  });

  it('freezes a PDF next to the document, makes a draft in Sign with the right body, and answers the Sign URL', async () => {
    const id = await fromOpportunity('Devis A');
    const r = await t.post('claire', `/api/documents/${id}/signature-requests`);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ requestUrn: 'urn:tunako:acme:sign:signrequest:req1', requestId: 'req1' });
    expect(r.body.signUrl).toMatch(/\/requests\/req1$/);
    const pdf = [...t.drive.files.values()].find((f) => f.name === 'Devis A, pour signature.pdf');
    expect(pdf?.folderId).toBe('space-claire');
    expect(pdf?.versions[0].bytes.subarray(0, 4).toString()).toBe('%PDF');
    expect(r.body.pdfFileUrn).toBe(`urn:tunako:acme:drive:file:${pdf?.id}`);
    const call = t.sign.calls.find((c) => c.path === '/api/requests');
    expect(call?.headers.authorization).toMatch(/^Bearer ey/); // the caller's own token, not a service
    const body = JSON.parse(call?.body.toString() as string);
    expect(body).toMatchObject({
      fileUrn: r.body.pdfFileUrn,
      sourceFileUrn: `urn:tunako:acme:drive:file:${id}`,
      originUrn: 'urn:tunako:acme:crm:opportunity:o1',
      title: 'Devis A',
      defaultSignaturePlacement: true,
      idempotencyKey: `docs-${id}-1`,
    });
    expect(body.signers).toEqual([
      {
        name: 'Hélène Verdier',
        email: 'helene@verdier.test',
        sourceUrn: 'urn:tunako:acme:crm:contact:c1',
        role: 'signer',
        step: 1,
      },
      { userId: 'claire', role: 'signer', step: 2 },
    ]);
    expect((await t.outbox()).length).toBeGreaterThan(0);
  });

  it('a double click gives one PDF and one draft', async () => {
    const id = await fromOpportunity('Devis B');
    const a = await t.post('claire', `/api/documents/${id}/signature-requests`);
    const b = await t.post('claire', `/api/documents/${id}/signature-requests`);
    expect(b.body.requestUrn).toBe(a.body.requestUrn);
    expect(b.body.pdfFileUrn).toBe(a.body.pdfFileUrn);
    expect([...t.drive.files.values()].filter((f) => f.name === 'Devis B, pour signature.pdf')).toHaveLength(
      1,
    );
  });

  it('the chosen signers replace the proposal', async () => {
    const id = await fromOpportunity('Devis C');
    await t.post('claire', `/api/documents/${id}/signature-requests`, {
      signers: [{ email: 'a@b.test', name: 'A B', role: 'signer' }],
    });
    const body = JSON.parse(t.sign.calls.at(-1)?.body.toString() as string);
    expect(body.signers).toEqual([{ email: 'a@b.test', name: 'A B', role: 'signer', step: 1 }]);
  });

  it('409 while a request is in progress or once signed, with the request named; 403 for a reader; 403 when Sign says the caller is no sender', async () => {
    const id = await fromOpportunity('Devis D');
    await t.db.query(
      "INSERT INTO signatures (request_urn, file_id, status) VALUES ('urn:tunako:acme:sign:signrequest:z1', $1, 'pending')",
      [id],
    );
    const r = await t.post('claire', `/api/documents/${id}/signature-requests`);
    expect(r.status).toBe(409);
    expect(r.body.requestUrn).toBe('urn:tunako:acme:sign:signrequest:z1');
    expect((await t.get('claire', `/api/documents/${id}/signature-preview`)).status).toBe(409);
    await t.file('b1', 'lecture.docx', docx(), { reader: ['zoe'] });
    expect((await t.post('zoe', '/api/documents/b1/signature-requests')).status).toBe(403);
    t.sign.refuse = 403;
    const mine = await fromOpportunity('Devis E');
    const refused = await t.post('claire', `/api/documents/${mine}/signature-requests`);
    t.sign.refuse = null;
    expect(refused.status).toBe(403);
  });
});

describe('create the invoice in Invoicerr', () => {
  const quoteDocx = async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const cell = (s: string) => `<w:tc><w:p><w:r><w:t>${s}</w:t></w:r></w:p></w:tc>`;
    const row = (...c: string[]) => `<w:tr>${c.map(cell).join('')}</w:tr>`;
    return Buffer.from(
      zipSync({
        '[Content_Types].xml': strToU8('<Types/>'),
        'word/document.xml': strToU8(
          `<w:document><w:body><w:tbl>${row('Désignation', 'Quantité', 'Prix unitaire', 'Montant HT')}${row('Fenêtre bois-alu', '12', '950,00 €', '11 400,00 €')}${row('Pose', '1', '1 200,00', '1 200,00')}${row('Total', '', '', '12 600,00')}</w:tbl></w:body></w:document>`,
        ),
      }),
    );
  };

  it('reads the lines of the first table that has the right columns', async () => {
    expect(linesOfDocx(await quoteDocx())).toEqual([
      { description: 'Fenêtre bois-alu', quantity: 12, unitPrice: 950 },
      { description: 'Pose', quantity: 1, unitPrice: 1200 },
    ]);
    expect(linesOfDocx(docx())).toEqual([]);
  });

  it('422 without a connector, with the reason', async () => {
    await t.file('i1', 'devis.docx', await quoteDocx(), {});
    const r = await t.post('claire', '/api/documents/i1/invoice-drafts', { customer: { name: 'X' } });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe('no-connector');
  });

  it('adds a draft invoice through the real routes: customer found or made, lines from the table, nothing sent', async () => {
    await t.put('root', '/api/admin/connectors/invoicerr', {
      enabled: true,
      baseUrl: t.invoicerr.url,
      apiKey: 'k-123',
    });
    const r = await t.post('claire', '/api/documents/i1/invoice-drafts', {
      customer: { name: 'Verdier Menuiseries', address: '14 rue de la Filature' },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ reference: 'F-2026-001', customerName: 'Verdier Menuiseries' });
    expect(r.body.lines).toHaveLength(2);
    expect(r.body.url).toBe(`${t.invoicerr.url}/invoices/inv-1`);
    expect(t.invoicerr.calls.every((c) => c.headers['x-api-key'] === 'k-123')).toBe(true);
    const made = t.invoicerr.created.at(-1);
    expect(made.data.lines[0]).toMatchObject({
      description: 'Fenêtre bois-alu',
      quantity: 12,
      unitPrice: 950,
    });
    expect(t.invoicerr.calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual([
      'GET /api/clients',
      'POST /api/clients',
      'POST /api/documents/types/invoice/actions/save-draft',
    ]);
  });

  it('takes the customer from the CRM opportunity the document came from', async () => {
    const id = await fromOpportunity('Devis F');
    const lines = [{ description: 'Pose', quantity: 1, unitPrice: 100 }];
    const r = await t.post('claire', `/api/documents/${id}/invoice-drafts`, { lines });
    expect(r.status).toBe(201);
    expect(r.body.customerName).toBe('Verdier Menuiseries');
  });

  it('422 with no lines or no customer; 502 when Invoicerr refuses', async () => {
    const id = await fromOpportunity('Devis G');
    expect((await t.post('claire', `/api/documents/${id}/invoice-drafts`, {})).body.error).toBe('no-lines');
    await t.file('i2', 'sans-crm.docx', await quoteDocx(), {});
    expect((await t.post('claire', '/api/documents/i2/invoice-drafts', {})).body.error).toBe('no-customer');
    t.invoicerr.status = 500;
    const r = await t.post('claire', '/api/documents/i1/invoice-drafts', {
      customer: { name: 'Verdier Menuiseries' },
    });
    t.invoicerr.status = 201;
    expect(r.status).toBe(502);
    expect((await t.post('zoe', '/api/documents/i1/invoice-drafts', {})).status).toBe(403);
  });
});
