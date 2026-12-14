import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pageCount } from '../src/documents.service';
import { blank, textDocument } from '../src/office/blank';
import { fillTemplate } from '../src/office/merge';
import { readZip, text } from '../src/office/zip';
import { startDocs, type TestDocs, waitFor } from './helpers';

// The REAL editing engine: Collabora Online (compose.dev.yaml, `npm run dev:engine`). Skipped unless
// DOCS_ENGINE_LIVE=1, so a run without the engine proves nothing about it and says so. It checks what no fake can:
// the editor loads a file through our WOPI paths, a save comes back through PutFile as a new Drive version, the
// conversions work on the files Docs generates, and the engine's own WOPI access check reaches our host.
const LIVE = process.env.DOCS_ENGINE_LIVE === '1';
const ENGINE = process.env.DOCS_ENGINE_URL ?? 'http://127.0.0.1:5140';
const d = LIVE ? describe : describe.skip;

let t: TestDocs;
let browserPage: Awaited<
  ReturnType<Awaited<ReturnType<typeof import('playwright')['chromium']['launch']>>['newPage']>
> | null = null;

d('real Collabora', () => {
  beforeAll(async () => {
    // The app listens on every interface so the engine (in its container) reaches it at host.docker.internal.
    t = await startDocs({
      host: '0.0.0.0',
      live: { internalUrl: ENGINE, publicUrl: ENGINE, wopiHostUrl: 'PLACEHOLDER' },
    });
    const port = new URL(t.url).port;
    await t.seedOrg(['claire'], ['root']);
    await t.grant([{ user: 'user:claire', relation: 'owner', object: 'folder:space-claire' }]);
    const put = await t.put('root', '/api/admin/engine', {
      kind: 'collabora',
      publicUrl: ENGINE,
      internalUrl: ENGINE,
      wopiHostUrl: `http://host.docker.internal:${port}`,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.version).toMatch(/^25\./);
  }, 60_000);
  afterAll(async () => {
    await browserPage?.context().browser()?.close();
    await t?.stop();
  });

  it('the engine answers its discovery and the admin test passes, WOPI callback included', async () => {
    const r = await t.post('root', '/api/admin/engine/test');
    expect(r.body.steps, JSON.stringify(r.body)).toEqual([
      expect.objectContaining({ name: 'discovery', ok: true }),
      expect.objectContaining({ name: 'wopi-callback', ok: true }),
      expect.objectContaining({ name: 'conversion', ok: true }),
    ]);
  });

  it('every blank file Docs makes converts to a PDF in the real engine (so each is a valid document)', async () => {
    for (const [kind, ext] of [
      ['text', 'docx'],
      ['text', 'odt'],
      ['spreadsheet', 'xlsx'],
      ['spreadsheet', 'ods'],
      ['presentation', 'pptx'],
      ['presentation', 'odp'],
    ] as const) {
      await t.file(`b-${ext}`, `blank.${ext}`, blank(kind, ext), {});
      const r = await t.get('claire', `/api/documents/b-${ext}/rendition`);
      expect(r.status, ext).toBe(200);
      expect(r.body.subarray(0, 4).toString(), ext).toBe('%PDF');
      expect(Number(r.headers.get('x-page-count')), ext).toBeGreaterThanOrEqual(1);
    }
  }, 120_000);

  it('a template filled by Docs renders its values; PDF/A and a docx to odt conversion work; a PNG of page 1', async () => {
    const tpl = textDocument('docx', 'Devis', [
      'Client : {{account.name}}',
      'Total : {{opportunity.amountExclTax}} EUR',
    ]);
    const filled = fillTemplate(tpl, 'docx', {
      'account.name': 'Verdier Menuiseries',
      'opportunity.amountExclTax': '15350',
    });
    await t.file('m1', 'devis.docx', filled, {});
    const odt = await t.post('claire', '/api/documents/m1/exports', { format: 'odt' });
    expect(odt.status).toBe(201);
    const made = [...t.drive.files.values()].find((f) => f.name === 'devis.odt');
    expect(text(readZip(made?.versions[0].bytes as Buffer), 'content.xml')).toContain('Verdier Menuiseries');
    const pdfa = await t.post('claire', '/api/documents/m1/exports', { format: 'pdf', pdfa: true });
    expect(pdfa.status).toBe(201);
    const pdf = [...t.drive.files.values()].find((f) => f.name === 'devis.pdf')?.versions[0].bytes as Buffer;
    expect(pdf.toString('latin1')).toContain('pdfaid');
    expect(pageCount(pdf)).toBe(1);
    const png = await t.get('claire', '/api/documents/m1/rendition?format=png');
    expect(png.body.subarray(1, 4).toString()).toBe('PNG');
  }, 120_000);

  it('the editor loads the document through /wopi, a typed sentence comes back through PutFile as a new Drive version, and the session ends clean', async () => {
    await t.file(
      'live1',
      'Devis Verdier.docx',
      textDocument('docx', 'Devis Verdier', ['Bonjour, voici le devis.']),
      {},
    );
    const s = await t.post('claire', '/api/documents/live1/sessions');
    expect(s.status).toBe(201);
    expect(s.body.access).toBe('edit');

    // A host page on 127.0.0.1 (the engine only lets its own hosts frame it) puts the editor in an iframe by form POST.
    const html = `<html><body style="margin:0"><form id=f action="${s.body.editor.url}" method=post target=ed>${Object.entries(
      s.body.editor.fields as Record<string, string>,
    )
      .map(([k, v]) => `<input type=hidden name="${k}" value="${v}">`)
      .join(
        '',
      )}</form><iframe name=ed style="width:1280px;height:780px;border:0"></iframe><script>f.submit()</script></body></html>`;
    const host = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(html);
    });
    await new Promise<void>((r) => host.listen(0, '127.0.0.1', r));
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      browserPage = page;
      // The engine opens a "what is new" dialog over the document once per browser and per engine version, a few
      // seconds after loading. It took the keystrokes of this test whenever it came up late (a slow runner). The
      // engine skips it when its own preferences say it was dismissed today, so say that before the editor loads.
      await page.addInitScript(() => {
        try {
          localStorage.setItem('WSDWelcomeDisabled', 'true');
          localStorage.setItem('WSDWelcomeDisabledDate', new Date().toDateString().replaceAll(' ', '-'));
        } catch {
          // a frame without storage: nothing to do
        }
      });
      await page.goto(`http://127.0.0.1:${(host.address() as AddressInfo).port}/`);
      // The engine fetched the file through our GetFile (as the person), then locked it.
      await waitFor(
        async () =>
          t.drive.calls.some(
            (c) => c.path.endsWith('/live1/download') && c.headers['x-tunako-act-as'] === 'claire',
          ),
        60_000,
      );
      await waitFor(
        async () =>
          (await t.db.query('SELECT 1 FROM wopi_locks WHERE file_id = $1', ['live1'])).rows.length === 1,
        30_000,
      );
      expect((await t.get('claire', '/api/documents/live1/editors')).body.editorsInUse).toBe(1);
      // Ready means the engine has drawn the document canvas: wait for that, not for a fixed time.
      const editor = page.frameLocator('iframe[name=ed]');
      const canvas = editor.locator('#document-canvas');
      await canvas.waitFor({ state: 'visible', timeout: 90_000 });
      await page.waitForTimeout(2000); // the first tiles and the cursor
      const box = await canvas.boundingBox();
      if (!box) throw new Error('the editor canvas has no box');
      // A plain mouse click at the canvas: the engine repaints it constantly, so it never counts as "stable".
      await page.mouse.click(box.x + box.width / 2, box.y + 200); // into the page
      await page.keyboard.type(' Ajout depuis Playwright.');
      await page.waitForTimeout(1500);
      await page.keyboard.press('Control+s'); // forces the save instead of waiting for the autosave
      if (process.env.DOCS_SHOT) await page.screenshot({ path: process.env.DOCS_SHOT });
      const sentence = () =>
        (t.drive.files.get('live1')?.versions ?? []).some((v: { bytes: Buffer }) =>
          text(readZip(v.bytes), 'word/document.xml').includes('Ajout depuis Playwright.'),
        );
      await waitFor(sentence, 60_000);
      const saved = t.drive.last('live1');
      expect(saved.createdBy).toBe('claire');
      expect(text(readZip(saved.bytes), 'word/document.xml')).toContain('Ajout depuis Playwright.');
      expect(text(readZip(saved.bytes), 'word/document.xml')).toContain('voici le devis');
      await page.close();
      // The tab closed: the engine saves what is left and releases its lock; Docs ends the session.
      await waitFor(
        async () =>
          (await t.db.query('SELECT 1 FROM wopi_locks WHERE file_id = $1', ['live1'])).rows.length === 0,
        60_000,
      );
      expect((await t.del('claire', `/api/sessions/${s.body.id}`)).status).toBe(204);
    } finally {
      await browser.close();
      browserPage = null;
      host.close();
    }
  }, 240_000);
});
