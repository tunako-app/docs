import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blank } from '../src/office/blank';
import { readZip } from '../src/office/zip';
import { startDocs, type TestDocs } from './helpers';

let t: TestDocs;
const docx = () => blank('text', 'docx');

beforeAll(async () => {
  t = await startDocs();
  await t.seedOrg(['claire', 'marc'], ['root']);
});
afterAll(() => t.stop());

describe('rights', () => {
  it('every admin route is 403 for a member and 401 without a token', async () => {
    const paths: Array<[string, string]> = [
      ['GET', '/api/admin/settings'],
      ['GET', '/api/admin/engine'],
      ['GET', '/api/admin/fonts'],
      ['GET', '/api/admin/compatibility-report'],
      ['GET', '/api/admin/export'],
      ['GET', '/api/admin/audit'],
      ['GET', '/api/admin/connectors/invoicerr'],
    ];
    for (const [m, p] of paths) {
      expect((await t.call('claire', m, p)).status, p).toBe(403);
      expect((await t.call(null, m, p)).status, p).toBe(401);
    }
    expect((await t.post('claire', '/api/admin/engine/test')).status).toBe(403);
    expect((await t.post('claire', '/api/admin/template-categories', { name: 'x' })).status).toBe(403);
  });

  it('/api/refs/describe answers 404 { urn, missing: true } to anything: Docs has no URN type', async () => {
    const r = await t.get('claire', '/api/refs/describe?urn=urn:tunako:acme:drive:file:f1');
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ urn: 'urn:tunako:acme:drive:file:f1', missing: true });
  });

  it('health and config.json are public', async () => {
    expect((await t.get(null, '/api/health')).status).toBe(200);
    expect((await t.get(null, '/config.json')).status).toBe(200);
  });
});

describe('settings', () => {
  it('reads the defaults: no ceiling of editors, macros ignored', async () => {
    const r = await t.get('root', '/api/admin/settings');
    expect(r.body).toMatchObject({
      whoCreates: 'everyone',
      maxFileSizeMb: 100,
      maxEditors: null,
      saveCoalesceSeconds: 300,
      macros: 'ignored',
      externalSharing: true,
    });
  });

  it('saves, journals, and validates: a default that is not allowed, a ceiling below 1, a size outside the list', async () => {
    const ok = await t.put('root', '/api/admin/settings', {
      allowedFormats: { text: ['docx'] },
      defaultFormats: { text: 'docx' },
      maxEditors: 5,
      macros: 'run',
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ allowedFormats: { text: ['docx'] }, maxEditors: 5, macros: 'ignored' }); // macros is not a setting
    expect((await t.put('root', '/api/admin/settings', { defaultFormats: { text: 'odt' } })).status).toBe(
      400,
    );
    expect((await t.put('root', '/api/admin/settings', { maxEditors: 0 })).status).toBe(400);
    expect((await t.put('root', '/api/admin/settings', { maxFileSizeMb: 7 })).status).toBe(400);
    expect((await t.put('root', '/api/admin/settings', { allowedFormats: { text: ['exe'] } })).status).toBe(
      400,
    );
    const cfg = await t.get('claire', '/api/config');
    expect(cfg.body).toMatchObject({ formats: { text: ['docx'] }, maxEditors: 5 });
    await t.put('root', '/api/admin/settings', {
      allowedFormats: { text: ['docx', 'odt', 'rtf', 'txt'] },
      maxEditors: null,
    });
    const audit = await t.get('root', '/api/admin/audit?type=settings.changed');
    expect(audit.body.items.length).toBeGreaterThanOrEqual(2);
    expect(audit.body.items[0]).toMatchObject({ type: 'settings.changed', actorId: 'root' });
  });

  it('a format that is no longer allowed is 415 at opening', async () => {
    await t.put('root', '/api/admin/settings', {
      allowedFormats: { text: ['docx'] },
      defaultFormats: { text: 'docx' },
    });
    await t.file('o1', 'vieux.rtf', Buffer.from('{\\rtf1}'), {});
    const r = await t.post('claire', '/api/documents/o1/sessions');
    await t.put('root', '/api/admin/settings', { allowedFormats: { text: ['docx', 'odt', 'rtf', 'txt'] } });
    expect(r.status).toBe(415);
  });

  it('hiding Tunako templates removes them from the gallery', async () => {
    expect(
      (await t.get('claire', '/api/templates')).body.items.some((i: any) => i.source === 'builtin'),
    ).toBe(true);
    await t.put('root', '/api/admin/settings', { hideBuiltinTemplates: true });
    expect(
      (await t.get('claire', '/api/templates')).body.items.some((i: any) => i.source === 'builtin'),
    ).toBe(false);
    await t.put('root', '/api/admin/settings', { hideBuiltinTemplates: false });
  });
});

describe('engine', () => {
  it('reports its health: status, version, addresses, the connection warning; never a secret', async () => {
    const r = await t.get('root', '/api/admin/engine');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      kind: 'collabora',
      edition: 'community',
      status: 'ok',
      version: '25.04.7.1',
      publicUrl: t.engine.url,
      connectionLimitWarning: true,
      wopi: { tokenTtlSeconds: 3600 },
    });
    expect(JSON.stringify(r.body)).not.toMatch(/password|secret(?!Ref)/i);
  });

  it('is "down" when it does not answer', async () => {
    t.engine.offline = true;
    const r = await t.get('root', '/api/admin/engine');
    const cfg = await t.get('claire', '/api/config');
    t.engine.offline = false;
    await t.get('root', '/api/admin/engine'); // a fresh check: the engine is back
    expect(r.body.status).toBe('down');
    expect(cfg.body.engineAvailable).toBe(false);
  });

  it('the test runs discovery, the WOPI callback (the engine fetches Docs) and a conversion, step by step', async () => {
    await t.put('root', '/api/admin/engine', {
      kind: 'collabora',
      publicUrl: t.engine.url,
      internalUrl: t.engine.url,
      wopiHostUrl: t.url,
    });
    const r = await t.post('root', '/api/admin/engine/test');
    expect(r.status).toBe(200);
    expect(r.body.steps.map((s: any) => [s.name, s.ok])).toEqual([
      ['discovery', true],
      ['wopi-callback', true],
      ['conversion', true],
    ]);
    expect(r.body.ok).toBe(true);
    // The callback address does not answer from the engine: the step says so.
    await t.put('root', '/api/admin/engine', {
      kind: 'collabora',
      publicUrl: t.engine.url,
      internalUrl: t.engine.url,
      wopiHostUrl: 'http://127.0.0.1:9',
    });
    const bad = await t.post('root', '/api/admin/engine/test');
    expect(bad.body.ok).toBe(false);
    expect(bad.body.steps.find((s: any) => s.name === 'wopi-callback').ok).toBe(false);
  });

  it('PUT: 400 for an address that is not https (except localhost), 422 when the discovery does not answer, 422 for a Vault reference', async () => {
    const base = {
      kind: 'collabora',
      publicUrl: t.engine.url,
      internalUrl: t.engine.url,
      wopiHostUrl: t.url,
    };
    expect(
      (await t.put('root', '/api/admin/engine', { ...base, publicUrl: 'http://office.example.com' })).status,
    ).toBe(400);
    expect(
      (await t.put('root', '/api/admin/engine', { ...base, internalUrl: 'https://127.0.0.1:1' })).status,
    ).toBe(422);
    expect(
      (
        await t.put('root', '/api/admin/engine', {
          ...base,
          adminSecretRef: 'urn:tunako:acme:vault:secret:s1',
        })
      ).status,
    ).toBe(422);
    const ok = await t.put('root', '/api/admin/engine', base);
    expect(ok.status).toBe(200);
    expect(ok.body.wopiHostUrl).toBe(t.url);
    expect((await t.get('root', '/api/admin/audit?type=engine.changed')).body.items.length).toBeGreaterThan(
      0,
    );
  });
});

describe('templates and categories', () => {
  it('the gallery: company templates first, the categories with their counts, filters', async () => {
    const cats = (await t.get('claire', '/api/template-categories')).body;
    expect(cats.map((c: any) => c.name)).toEqual(['Courrier', 'Devis', 'Contrat', 'Compte rendu']);
    t.drive.put('tp1', 'Lettre client.docx', docx(), 'root');
    const made = await t.post('root', '/api/admin/templates', {
      fileUrn: 'urn:tunako:acme:drive:file:tp1',
      name: 'Lettre à un client',
      categoryId: cats[0].id,
      description: 'Suite à visite',
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      source: 'company',
      kind: 'text',
      format: 'docx',
      mergeSource: 'none',
      onboarding: false,
      fileUrn: 'urn:tunako:acme:drive:file:tp1',
    });
    const g = (await t.get('claire', '/api/templates')).body;
    expect(g.items[0].name).toBe('Lettre à un client'); // the organization's first
    expect(g.categories.find((c: any) => c.name === 'Courrier').count).toBe(2); // the company one and the built-in letter
    expect(
      (await t.get('claire', `/api/templates?category=${cats[1].id}`)).body.items.every(
        (i: any) => i.category.name === 'Devis',
      ),
    ).toBe(true);
    expect((await t.get('claire', '/api/templates?kind=spreadsheet')).body.items).toHaveLength(0);
    expect((await t.get('claire', `/api/templates/${made.body.id}`)).body.name).toBe('Lettre à un client');
    expect((await t.get('claire', '/api/templates/00000000-0000-0000-0000-000000000000')).status).toBe(404);
  });

  it('admin: 403 when the admin may not read the file, 400 for a format that is not allowed or an unknown category; patch; delete; journaled', async () => {
    const cats = (await t.get('claire', '/api/template-categories')).body;
    expect(
      (
        await t.post('root', '/api/admin/templates', {
          fileUrn: 'urn:tunako:acme:drive:file:ghost',
          name: 'x',
          categoryId: cats[0].id,
        })
      ).status,
    ).toBe(403);
    t.drive.put('tp2', 'image.png', Buffer.from('x'), 'root');
    expect(
      (
        await t.post('root', '/api/admin/templates', {
          fileUrn: 'urn:tunako:acme:drive:file:tp2',
          name: 'x',
          categoryId: cats[0].id,
        })
      ).status,
    ).toBe(400);
    t.drive.put('tp3', 'Contrat.docx', docx(), 'root');
    expect(
      (
        await t.post('root', '/api/admin/templates', {
          fileUrn: 'urn:tunako:acme:drive:file:tp3',
          name: 'x',
          categoryId: '00000000-0000-0000-0000-000000000000',
        })
      ).status,
    ).toBe(400);
    const made = await t.post('root', '/api/admin/templates', {
      fileUrn: 'urn:tunako:acme:drive:file:tp3',
      name: 'Contrat-cadre',
      categoryId: cats[2].id,
    });
    const patched = await t.patch('root', `/api/admin/templates/${made.body.id}`, {
      name: 'Contrat-cadre fournisseur',
      categoryId: cats[0].id,
      mergeSource: 'crm-opportunity',
      onboarding: true,
    });
    expect(patched.body).toMatchObject({
      name: 'Contrat-cadre fournisseur',
      category: { name: 'Courrier' },
      mergeSource: 'crm-opportunity',
      onboarding: true,
    });
    expect((await t.del('root', `/api/admin/templates/${made.body.id}`)).status).toBe(204);
    expect((await t.get('claire', `/api/templates/${made.body.id}`)).status).toBe(404);
    expect(t.drive.files.has('tp3')).toBe(true); // the Drive file is not touched
    const types = (await t.get('root', '/api/admin/audit?limit=100')).body.items.map((i: any) => i.type);
    expect(types).toEqual(expect.arrayContaining(['template.added', 'template.changed', 'template.removed']));
    const builtin = (await t.get('claire', '/api/templates?q=Lettre%20professionnelle')).body.items[0];
    expect((await t.patch('root', `/api/admin/templates/${builtin.id}`, { name: 'x' })).status).toBe(403);
    expect((await t.del('root', `/api/admin/templates/${builtin.id}`)).status).toBe(403);
  });

  it('categories: add, rename, reorder, 409 on a duplicate name, 409 deleting a category that holds templates', async () => {
    const c = await t.post('root', '/api/admin/template-categories', { name: 'Finance' });
    expect(c.status).toBe(201);
    expect((await t.post('root', '/api/admin/template-categories', { name: 'finance' })).status).toBe(409);
    const renamed = await t.patch('root', `/api/admin/template-categories/${c.body.id}`, {
      name: 'Finance et compta',
      position: 9,
    });
    expect(renamed.body).toMatchObject({ name: 'Finance et compta', position: 9 });
    const cats = (await t.get('claire', '/api/template-categories')).body;
    expect(cats.at(-1).name).toBe('Finance et compta');
    expect((await t.del('root', `/api/admin/template-categories/${cats[0].id}`)).status).toBe(409);
    expect((await t.del('root', `/api/admin/template-categories/${c.body.id}`)).status).toBe(204);
  });

  it('merge fields are listed when the CRM is there, empty otherwise; the preview says filled or missing, from the template', async () => {
    const fields = (await t.get('claire', '/api/merge-fields')).body;
    expect(fields.map((f: any) => f.name)).toContain('account.name');
    expect(fields.find((f: any) => f.name === 'lines').kind).toBe('table');
    t.crm.opportunities.set('o1', {
      fields: { 'account.name': 'Verdier Menuiseries', 'opportunity.name': 'Parc de fenêtres' },
    });
    const quote = (await t.get('claire', '/api/templates?q=Devis%20simple')).body.items[0];
    const p = await t.post('claire', `/api/templates/${quote.id}/merge-preview`, {
      mergeFrom: 'urn:tunako:acme:crm:opportunity:o1',
    });
    expect(p.status).toBe(200);
    expect(p.body.source).toEqual({ urn: 'urn:tunako:acme:crm:opportunity:o1', label: 'Parc de fenêtres' });
    const by = Object.fromEntries(p.body.fields.map((f: any) => [f.name, f]));
    expect(by['account.name']).toMatchObject({ status: 'filled', preview: 'Verdier Menuiseries' });
    expect(by['account.address'].status).toBe('missing');
    expect(by.lines.status).toBe('missing');
    expect(
      (
        await t.post('claire', `/api/templates/${quote.id}/merge-preview`, {
          mergeFrom: 'urn:tunako:acme:people:employee:e1',
        })
      ).status,
    ).toBe(422);
    t.crm.forbid.add('o1');
    expect(
      (
        await t.post('claire', `/api/templates/${quote.id}/merge-preview`, {
          mergeFrom: 'urn:tunako:acme:crm:opportunity:o1',
        })
      ).status,
    ).toBe(403);
    t.crm.forbid.delete('o1');
    const off = await startDocs({ apps: ['id', 'home', 'drive', 'docs'] });
    try {
      expect((await off.get('claire', '/api/merge-fields')).body).toEqual([]);
    } finally {
      await off.stop();
    }
  });
});

describe('fonts, reports, export, connector', () => {
  it('fonts: a TrueType, OpenType or WOFF2 file from Drive, pending until the engine has loaded it', async () => {
    t.drive.put('ft1', 'Charter-Sans.ttf', Buffer.from('ttf'), 'root');
    t.drive.put('ft2', 'notes.txt', Buffer.from('x'), 'root');
    expect(
      (await t.post('root', '/api/admin/fonts', { fileUrn: 'urn:tunako:acme:drive:file:ft2' })).status,
    ).toBe(400);
    const f = await t.post('root', '/api/admin/fonts', { fileUrn: 'urn:tunako:acme:drive:file:ft1' });
    expect(f.status).toBe(201);
    expect(f.body).toMatchObject({ name: 'Charter-Sans.ttf', status: 'pending' });
    expect((await t.get('root', '/api/admin/fonts')).body).toHaveLength(1);
    expect((await t.del('root', `/api/admin/fonts/${f.body.id}`)).status).toBe(204);
    expect((await t.get('root', '/api/admin/fonts')).body).toHaveLength(0);
  });

  it('the compatibility report counts what happened at each first opening, filters, and downloads as CSV', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    await t.file('cr1', 'propre.docx', docx(), {});
    await t.file(
      'cr2',
      'macros.docx',
      Buffer.from(zipSync({ ...readZip(docx()), 'word/vbaProject.bin': strToU8('v') })),
      {},
    );
    await t.post('claire', '/api/documents/cr1/sessions');
    await t.post('claire', '/api/documents/cr2/sessions');
    const r = await t.get('root', '/api/admin/compatibility-report');
    expect(r.body.totals.files).toBeGreaterThanOrEqual(2);
    expect(r.body.totals.deviations).toBeGreaterThanOrEqual(1);
    const dev = await t.get('root', '/api/admin/compatibility-report?result=deviations');
    expect(dev.body.items.map((i: any) => i.name)).toContain('macros.docx');
    expect(dev.body.items.find((i: any) => i.name === 'macros.docx').findings[0]).toMatchObject({
      kind: 'macro',
    });
    expect((await t.get('root', '/api/admin/compatibility-report?result=bad')).status).toBe(400);
    const csv = await t.call('root', 'GET', '/api/admin/compatibility-report', undefined, {
      Accept: 'text/csv',
    });
    expect(csv.headers.get('content-type')).toContain('text/csv');
    expect(csv.body).toContain('macros.docx');
  });

  it('the published list of what the engine does not reproduce, for any member', async () => {
    const r = await t.get('claire', '/api/unsupported-elements');
    expect(r.body.engineVersion).toBe('25.04.7.1');
    expect(r.body.items.map((i: any) => i.kind)).toEqual(
      expect.arrayContaining(['macro', 'ole-object', 'activex', 'animation']),
    );
    expect(r.body.items.find((i: any) => i.kind === 'macro').handling).toMatch(/Never run/);
  });

  it('exports the settings, categories, templates and fonts as JSON', async () => {
    const r = await t.get('root', '/api/admin/export');
    expect(r.body).toMatchObject({ settings: { macros: 'ignored' } });
    expect(r.body.categories.length).toBeGreaterThan(3);
    expect(r.body.templates.length).toBeGreaterThan(3);
  });

  it('the Invoicerr connector: https only, the key stored encrypted and never returned, a Vault reference is 422, the test asks Invoicerr', async () => {
    expect((await t.get('root', '/api/admin/connectors/invoicerr')).body).toEqual({
      enabled: false,
      baseUrl: '',
      secretRef: null,
      apiKeySet: false,
    });
    expect((await t.post('root', '/api/admin/connectors/invoicerr/test')).status).toBe(422);
    expect(
      (
        await t.put('root', '/api/admin/connectors/invoicerr', {
          enabled: true,
          baseUrl: 'http://invoices.example.com',
          apiKey: 'k',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.put('root', '/api/admin/connectors/invoicerr', {
          enabled: true,
          baseUrl: 'https://invoices.example.com',
          secretRef: 'urn:tunako:acme:vault:secret:s1',
        })
      ).status,
    ).toBe(422);
    const ok = await t.put('root', '/api/admin/connectors/invoicerr', {
      enabled: true,
      baseUrl: t.invoicerr.url,
      apiKey: 'secret-key-1',
    });
    expect(ok.body).toEqual({ enabled: true, baseUrl: t.invoicerr.url, secretRef: null, apiKeySet: true });
    const { rows } = await t.db.query<{ secret_enc: string }>(
      "SELECT secret_enc FROM connectors WHERE name = 'invoicerr'",
    );
    expect(rows[0].secret_enc).not.toContain('secret-key-1');
    expect(JSON.stringify((await t.get('root', '/api/admin/connectors/invoicerr')).body)).not.toContain(
      'secret-key-1',
    );
    expect((await t.post('root', '/api/admin/connectors/invoicerr/test')).body).toEqual({
      ok: true,
      status: 200,
    });
    expect((await t.get('claire', '/api/config')).body.apps.invoicerr).toBe(true);
    // Saving again without a key keeps the stored one.
    await t.put('root', '/api/admin/connectors/invoicerr', { enabled: true, baseUrl: t.invoicerr.url });
    expect((await t.post('root', '/api/admin/connectors/invoicerr/test')).body.ok).toBe(true);
  });
});
