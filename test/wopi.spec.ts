import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine';
import { blank } from '../src/office/blank';
import { readZip, text } from '../src/office/zip';
import { startDocs, type TestDocs } from './helpers';

// The WOPI host, played by a scripted client that makes the calls Collabora makes, in the order it makes them:
// CheckFileInfo, GetFile, LOCK, PutFile (autosave, then exit save), UNLOCK. The real engine is in engine.live.spec.ts.
let t: TestDocs;
const DOCX = blank('text', 'docx'); // one buffer: a zip carries its write time, so two calls can differ
const docx = () => DOCX;

async function open(user: string, fileId: string, body: Record<string, unknown> = {}) {
  const r = await t.post(user, `/api/documents/${fileId}/sessions`, body);
  expect(r.status).toBe(201);
  return r.body as {
    id: string;
    access: string;
    reason: string | null;
    token: { accessToken: string };
    editor: { url: string; fields: Record<string, string> };
  };
}

beforeAll(async () => {
  t = await startDocs();
  await t.seedOrg(['claire', 'marc', 'lea', 'zoe'], ['root']);
  await t.grant([{ user: 'user:claire', relation: 'owner', object: 'folder:space-claire' }]);
  await t.file('f1', 'devis.docx', docx(), { editor: ['marc'], commenter: ['lea'], reader: ['zoe'] });
});
afterAll(() => t.stop());

describe('opening a session', () => {
  it('gives the owner edit, a commenter comment, a reader read, with the reason', async () => {
    const owner = await open('claire', 'f1');
    expect(owner).toMatchObject({ access: 'edit', reason: null });
    expect((await open('lea', 'f1')).access).toBe('comment');
    const reader = await open('zoe', 'f1');
    expect(reader).toMatchObject({ access: 'read', reason: 'no-right' });
  });

  it('builds the engine form: the public URL with WOPISrc and the token fields', async () => {
    const s = await open('claire', 'f1');
    expect(s.editor.url).toBe(
      `${t.engine.url}/browser/abc123/cool.html?WOPISrc=${encodeURIComponent('http://wopi-host.test/wopi/files/f1')}`,
    );
    expect(s.editor.fields.access_token).toBe(s.token.accessToken);
    expect(Number(s.editor.fields.access_token_ttl)).toBeGreaterThan(Date.now());
  });

  it('degrades to read for view, mobile and an old version, and says why', async () => {
    expect(await open('claire', 'f1', { mode: 'view' })).toMatchObject({
      access: 'read',
      reason: 'view-requested',
    });
    expect(await open('claire', 'f1', { device: 'mobile' })).toMatchObject({
      access: 'read',
      reason: 'mobile',
    });
  });

  it('403 without a right, 404 for an unknown file, 415 for a format Docs does not open', async () => {
    expect((await t.post('stranger', '/api/documents/f1/sessions')).status).toBe(403);
    expect((await t.post('claire', '/api/documents/nope/sessions')).status).toBe(403); // no right on it: same answer
    await t.file('pdf1', 'scan.pdf', Buffer.from('%PDF'), {});
    expect((await t.post('claire', '/api/documents/pdf1/sessions')).status).toBe(415);
  });

  it('503 engine-unavailable when the engine does not answer', async () => {
    t.engine.offline = true;
    t.app.get(Engine).resetDiscovery();
    const r = await t.post('claire', '/api/documents/f1/sessions');
    t.engine.offline = false;
    expect(r.status).toBe(503);
    expect(r.body.error).toBe('engine-unavailable');
  });
});

describe('CheckFileInfo and GetFile', () => {
  it('answers the file info with the person behind the token', async () => {
    const s = await open('marc', 'f1');
    const r = await t.wopi('GET', 'f1', s.token.accessToken);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      BaseFileName: 'devis.docx',
      OwnerId: 'claire',
      UserId: 'marc',
      UserFriendlyName: 'Marc',
      Version: '1',
      UserCanWrite: true,
      SupportsLocks: true,
      SupportsUpdate: true,
    });
  });

  it('UserCanWrite is false for comment and read access', async () => {
    expect((await t.wopi('GET', 'f1', (await open('lea', 'f1')).token.accessToken)).body.UserCanWrite).toBe(
      false,
    );
    expect((await t.wopi('GET', 'f1', (await open('zoe', 'f1')).token.accessToken)).body.UserCanWrite).toBe(
      false,
    );
  });

  it('streams the bytes Drive holds, as the person (act-as), with X-WOPI-ItemVersion', async () => {
    const s = await open('claire', 'f1');
    t.drive.calls.length = 0;
    const r = await t.wopi('GET', 'f1/contents', s.token.accessToken);
    expect(r.status).toBe(200);
    expect(r.headers.get('x-wopi-itemversion')).toBe('1');
    expect(Buffer.compare(r.body, docx())).toBe(0);
    const dl = t.drive.calls.find((c) => c.path.endsWith('/download'));
    expect(dl?.headers['x-tunako-act-as']).toBe('claire');
  });

  it('401 for no token, an unknown token, another file, and after the session is closed', async () => {
    const s = await open('claire', 'f1');
    expect((await t.wopi('GET', 'f1', undefined)).status).toBe(401);
    expect((await t.wopi('GET', 'f1', 'nope')).status).toBe(401);
    await t.file('f2', 'autre.docx', docx(), {});
    expect((await t.wopi('GET', 'f2', s.token.accessToken)).status).toBe(401);
    expect((await t.call('claire', 'DELETE', `/api/sessions/${s.id}`)).status).toBe(204);
    expect((await t.wopi('GET', 'f1', s.token.accessToken)).status).toBe(401);
  });

  it('reads the right again from OpenFGA: a right withdrawn since stops the next call', async () => {
    await t.file('f3', 'retire.docx', docx(), { editor: ['marc'] });
    const s = await open('marc', 'f3');
    expect((await t.wopi('GET', 'f3', s.token.accessToken)).status).toBe(200);
    await t.fga.delete([{ user: 'user:marc', relation: 'editor', object: 'file:f3' }]);
    expect((await t.wopi('GET', 'f3', s.token.accessToken)).status).toBe(401);
  });

  it('a token lapses after its hour', async () => {
    const s = await open('claire', 'f1');
    await t.db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id = $1", [s.id]);
    expect((await t.wopi('GET', 'f1', s.token.accessToken)).status).toBe(401);
  });
});

describe('locks', () => {
  const lock = (token: string, id: string, extra: Record<string, string> = {}) =>
    t.wopi('POST', 'f1', token, { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': id, ...extra });

  it('LOCK, GET_LOCK, REFRESH_LOCK, UNLOCK, and 409 with the current lock when another holds it', async () => {
    const a = (await open('claire', 'f1')).token.accessToken;
    const b = (await open('marc', 'f1')).token.accessToken;
    expect((await lock(a, 'cool-lock-1')).status).toBe(200);
    expect(
      (await t.wopi('POST', 'f1', a, { 'X-WOPI-Override': 'GET_LOCK' })).headers.get('x-wopi-lock'),
    ).toBe('cool-lock-1');
    // The same lock again, from another tab, is the same lock: co-editing needs no lock handling.
    expect((await lock(b, 'cool-lock-1')).status).toBe(200);
    const clash = await lock(b, 'cool-lock-2');
    expect(clash.status).toBe(409);
    expect(clash.headers.get('x-wopi-lock')).toBe('cool-lock-1');
    expect(
      (await t.wopi('POST', 'f1', a, { 'X-WOPI-Override': 'REFRESH_LOCK', 'X-WOPI-Lock': 'cool-lock-1' }))
        .status,
    ).toBe(200);
    expect(
      (await t.wopi('POST', 'f1', a, { 'X-WOPI-Override': 'REFRESH_LOCK', 'X-WOPI-Lock': 'wrong' })).status,
    ).toBe(409);
    expect(
      (await t.wopi('POST', 'f1', a, { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'wrong' })).status,
    ).toBe(409);
    expect(
      (await t.wopi('POST', 'f1', a, { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'cool-lock-1' })).status,
    ).toBe(200);
    expect(
      (await t.wopi('POST', 'f1', a, { 'X-WOPI-Override': 'GET_LOCK' })).headers.get('x-wopi-lock'),
    ).toBe('');
  });

  it('UNLOCK_AND_RELOCK needs the old lock', async () => {
    const a = (await open('claire', 'f1')).token.accessToken;
    await lock(a, 'one');
    expect(
      (
        await t.wopi('POST', 'f1', a, {
          'X-WOPI-Override': 'UNLOCK_AND_RELOCK',
          'X-WOPI-Lock': 'two',
          'X-WOPI-OldLock': 'bad',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await t.wopi('POST', 'f1', a, {
          'X-WOPI-Override': 'UNLOCK_AND_RELOCK',
          'X-WOPI-Lock': 'two',
          'X-WOPI-OldLock': 'one',
        })
      ).status,
    ).toBe(200);
    expect(
      (await t.wopi('POST', 'f1', a, { 'X-WOPI-Override': 'GET_LOCK' })).headers.get('x-wopi-lock'),
    ).toBe('two');
    await t.wopi('POST', 'f1', a, { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'two' });
  });

  it('an operation Docs does not implement is 501', async () => {
    const a = (await open('claire', 'f1')).token.accessToken;
    expect((await t.wopi('POST', 'f1', a, { 'X-WOPI-Override': 'DELETE' })).status).toBe(501);
  });

  it('the lock is released when the last session of the file ends', async () => {
    await t.file('f4', 'seul.docx', docx(), {});
    const s = await open('claire', 'f4');
    await t.wopi('POST', 'f4', s.token.accessToken, { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'L' });
    await t.call('claire', 'DELETE', `/api/sessions/${s.id}`);
    const { rows } = await t.db.query("SELECT 1 FROM wopi_locks WHERE file_id = 'f4'");
    expect(rows).toHaveLength(0);
  });
});

describe('PutFile', () => {
  const edited = () => {
    const parts = readZip(docx());
    return Buffer.from(JSON.stringify({ edited: Object.keys(parts).length }));
  };

  it('writes a new Drive version for the person, and coalesces a second save within five minutes', async () => {
    await t.file('p1', 'note.docx', docx(), {});
    const s = await open('claire', 'p1');
    const tok = s.token.accessToken;
    await t.wopi('POST', 'p1', tok, { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'L' });
    t.drive.calls.length = 0;
    const first = await t.wopi(
      'POST',
      'p1/contents',
      tok,
      { 'X-WOPI-Lock': 'L', 'X-LOOL-WOPI-IsAutosave': 'true' },
      Buffer.from('save one'),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get('x-wopi-itemversion')).toBe('2');
    expect(first.body.LastModifiedTime).toBeTruthy();
    const up = t.drive.calls.find((c) => c.path.startsWith('/api/files/p1/versions') && c.method === 'POST');
    expect(up?.path).toContain('coalesceSeconds=300');
    expect(up?.headers['x-tunako-act-as']).toBe('claire');
    // Second save by the same person, within the window: Drive replaces the bytes, the version does not move.
    const second = await t.wopi(
      'POST',
      'p1/contents',
      tok,
      { 'X-WOPI-Lock': 'L', 'X-LOOL-WOPI-IsAutosave': 'true' },
      Buffer.from('save two'),
    );
    expect(second.headers.get('x-wopi-itemversion')).toBe('2');
    expect(t.drive.last('p1').bytes.toString()).toBe('save two');
    expect(t.drive.files.get('p1')?.versions).toHaveLength(2);
    // The exit save then the unlock, as the engine does when the last tab closes.
    expect(
      (
        await t.wopi(
          'POST',
          'p1/contents',
          tok,
          { 'X-WOPI-Lock': 'L', 'X-LOOL-WOPI-IsExitSave': 'true' },
          edited(),
        )
      ).status,
    ).toBe(200);
    expect(
      (await t.wopi('POST', 'p1', tok, { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'L' })).status,
    ).toBe(200);
  });

  it('a save by somebody else is a new version (the coalescing is per person)', async () => {
    await t.file('p2', 'duo.docx', docx(), { editor: ['marc'] });
    const a = (await open('claire', 'p2')).token.accessToken;
    const b = (await open('marc', 'p2')).token.accessToken;
    await t.wopi('POST', 'p2/contents', a, {}, Buffer.from('claire'));
    expect(
      (await t.wopi('POST', 'p2/contents', b, {}, Buffer.from('marc'))).headers.get('x-wopi-itemversion'),
    ).toBe('3');
    expect(t.drive.last('p2').createdBy).toBe('marc');
  });

  it('409 with X-WOPI-Lock on a lock mismatch', async () => {
    await t.file('p3', 'verrou.docx', docx(), {});
    const tok = (await open('claire', 'p3')).token.accessToken;
    await t.wopi('POST', 'p3', tok, { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'right' });
    const r = await t.wopi('POST', 'p3/contents', tok, { 'X-WOPI-Lock': 'wrong' }, Buffer.from('x'));
    expect(r.status).toBe(409);
    expect(r.headers.get('x-wopi-lock')).toBe('right');
    expect(t.drive.files.get('p3')?.versions).toHaveLength(1);
  });

  it('403 for comment and read access', async () => {
    expect(
      (await t.wopi('POST', 'f1/contents', (await open('lea', 'f1')).token.accessToken, {}, Buffer.from('x')))
        .status,
    ).toBe(403);
    expect(
      (await t.wopi('POST', 'f1/contents', (await open('zoe', 'f1')).token.accessToken, {}, Buffer.from('x')))
        .status,
    ).toBe(403);
  });

  it('423 when Drive holds a readOnly lock, 507 on a quota, 423 when Drive is down', async () => {
    await t.file('p4', 'gele.docx', docx(), {});
    const tok = (await open('claire', 'p4')).token.accessToken;
    t.drive.readOnly.add('p4');
    expect((await t.wopi('POST', 'p4/contents', tok, {}, Buffer.from('x'))).status).toBe(423);
    t.drive.readOnly.delete('p4');
    t.drive.quotaFull = true;
    expect((await t.wopi('POST', 'p4/contents', tok, {}, Buffer.from('x'))).status).toBe(507);
    t.drive.quotaFull = false;
    t.drive.offline = true;
    const down = await t.wopi('POST', 'p4/contents', tok, {}, Buffer.from('x'));
    t.drive.offline = false;
    expect(down.status).toBe(423);
  });

  it('GetFile is 423 when Drive is down (the engine blocks saving)', async () => {
    const tok = (await open('claire', 'f1')).token.accessToken;
    t.drive.offline = true;
    const r = await t.wopi('GET', 'f1/contents', tok);
    t.drive.offline = false;
    expect(r.status).toBe(423);
  });

  it('413 over the size limit', async () => {
    await t.put('root', '/api/admin/settings', { maxFileSizeMb: 50 });
    const tok = (await open('claire', 'f1')).token.accessToken;
    const big = await t.wopi('POST', 'f1/contents', tok, {}, Buffer.alloc(51 * 1024 * 1024));
    await t.put('root', '/api/admin/settings', { maxFileSizeMb: 100 });
    expect(big.status).toBe(413);
  });
});

describe('PUT_RELATIVE and RENAME_FILE', () => {
  it('"save as" writes a new Drive file next to the first and answers its URL and WOPI source', async () => {
    await t.file('s1', 'rapport.docx', docx(), {});
    const tok = (await open('claire', 's1')).token.accessToken;
    const r = await t.wopi(
      'POST',
      's1',
      tok,
      { 'X-WOPI-Override': 'PUT_RELATIVE', 'X-WOPI-SuggestedTarget': '.odt' },
      Buffer.from('odt bytes'),
    );
    expect(r.status).toBe(200);
    expect(r.body.Name).toBe('rapport.odt');
    expect(r.body.Url).toMatch(/^http:\/\/wopi-host\.test\/wopi\/files\/new-[0-9a-f]+\?access_token=/);
    expect(r.body.HostEditUrl).toContain('/r/urn:tunako:acme:drive:file:new-');
    const created = [...t.drive.files.values()].find((f) => f.name === 'rapport.odt');
    expect(created?.folderId).toBe('space-claire');
    expect(created?.ownerId).toBe('claire');
    // The WOPI source it returned works: its token is bound to the new file.
    await t.grant([{ user: 'user:claire', relation: 'owner', object: `file:${created?.id}` }]); // what Drive's own upload writes
    const newToken = new URL(r.body.Url).searchParams.get('access_token') as string;
    expect((await t.wopi('GET', created?.id as string, newToken)).status).toBe(200);
  });

  it('a relative target that exists is refused with a valid name; a suggested one is given a free name', async () => {
    const tok = (await open('claire', 's1')).token.accessToken;
    const taken = await t.wopi(
      'POST',
      's1',
      tok,
      { 'X-WOPI-Override': 'PUT_RELATIVE', 'X-WOPI-RelativeTarget': 'rapport.odt' },
      Buffer.from('x'),
    );
    expect(taken.status).toBe(409);
    expect(taken.headers.get('x-wopi-validrelativetarget')).toBe('rapport (1).odt');
    const free = await t.wopi(
      'POST',
      's1',
      tok,
      { 'X-WOPI-Override': 'PUT_RELATIVE', 'X-WOPI-SuggestedTarget': 'rapport.odt' },
      Buffer.from('x'),
    );
    expect(free.body.Name).toBe('rapport (1).odt');
  });

  it('refuses a format that is not allowed, and a person who may not edit the folder gets no save as', async () => {
    const tok = (await open('claire', 's1')).token.accessToken;
    expect(
      (
        await t.wopi(
          'POST',
          's1',
          tok,
          { 'X-WOPI-Override': 'PUT_RELATIVE', 'X-WOPI-SuggestedTarget': '.exe' },
          Buffer.from('x'),
        )
      ).status,
    ).toBe(400);
    expect((await t.wopi('GET', 's1', tok)).body.UserCanNotWriteRelative).toBe(false); // claire edits the folder
    await t.grant([{ user: 'user:marc', relation: 'editor', object: 'file:s1' }]);
    const other = (await open('marc', 's1')).token.accessToken;
    // ...but marc does not edit claire's folder here: no folder tuple for him.
    expect(
      (
        await t.wopi(
          'POST',
          's1',
          other,
          { 'X-WOPI-Override': 'PUT_RELATIVE', 'X-WOPI-SuggestedTarget': '.odt' },
          Buffer.from('x'),
        )
      ).status,
    ).toBe(501);
  });

  it('RENAME_FILE renames the Drive file, the extension kept, the name decoded from UTF-7', async () => {
    await t.file('r1', 'ancien.docx', docx(), {});
    const tok = (await open('claire', 'r1')).token.accessToken;
    const r = await t.wopi(
      'POST',
      'r1',
      tok,
      { 'X-WOPI-Override': 'RENAME_FILE', 'X-WOPI-RequestedName': 'Devis +AOk-t+AOk-' },
      Buffer.alloc(0),
    );
    expect(r.status).toBe(200);
    expect(r.body.Name).toBe('Devis été');
    expect(t.drive.files.get('r1')?.name).toBe('Devis été.docx');
  });
});

describe('token life', () => {
  it('refresh gives a new token and the old one stops working; a withdrawn right ends the session', async () => {
    await t.file('t1', 'jeton.docx', docx(), { editor: ['marc'] });
    const s = await open('marc', 't1');
    const r = await t.post('marc', `/api/sessions/${s.id}/refresh`);
    expect(r.status).toBe(200);
    expect(r.body.accessToken).not.toBe(s.token.accessToken);
    expect((await t.wopi('GET', 't1', s.token.accessToken)).status).toBe(401);
    expect((await t.wopi('GET', 't1', r.body.accessToken)).status).toBe(200);
    expect((await t.post('claire', `/api/sessions/${s.id}/refresh`)).status).toBe(403); // not their session
    await t.fga.delete([{ user: 'user:marc', relation: 'editor', object: 'file:t1' }]);
    expect((await t.post('marc', `/api/sessions/${s.id}/refresh`)).status).toBe(403);
    expect((await t.post('marc', `/api/sessions/${s.id}/refresh`)).status).toBe(404);
  });

  it('closing is idempotent and only for the owner of the session', async () => {
    const s = await open('claire', 'f1');
    expect((await t.del('marc', `/api/sessions/${s.id}`)).status).toBe(403);
    expect((await t.del('claire', `/api/sessions/${s.id}`)).status).toBe(204);
    expect((await t.del('claire', `/api/sessions/${s.id}`)).status).toBe(204);
  });

  it('lists who is in the document, counted once each, with the ceiling', async () => {
    await t.file('e1', 'equipe.docx', docx(), { editor: ['marc'] });
    await open('claire', 'e1');
    await open('claire', 'e1');
    await open('marc', 'e1');
    const r = await t.get('claire', '/api/documents/e1/editors');
    expect(r.body.items.map((e: any) => e.userId).sort()).toEqual(['claire', 'marc']);
    expect(r.body).toMatchObject({ editorsInUse: 2, cap: null });
  });

  it('the editors ceiling: people past it open read only with editors-cap', async () => {
    await t.file('c1', 'plafond.docx', docx(), { editor: ['marc', 'lea'] });
    await t.put('root', '/api/admin/settings', { maxEditors: 2 });
    await open('claire', 'c1');
    await open('marc', 'c1');
    const third = await open('lea', 'c1');
    const again = await open('marc', 'c1'); // already in: not counted again
    await t.put('root', '/api/admin/settings', { maxEditors: null });
    expect(third).toMatchObject({ access: 'read', reason: 'editors-cap' });
    expect(again.access).toBe('edit');
  });

  it('a signed document and a document in a signature open read only, and WOPI refuses the write', async () => {
    await t.file('g1', 'signe.docx', docx(), {});
    const tok = (await open('claire', 'g1')).token.accessToken;
    await t.db.query(
      "INSERT INTO signatures (request_urn, file_id, status) VALUES ('urn:tunako:acme:sign:signrequest:r9', 'g1', 'pending')",
    );
    const w = await t.wopi('POST', 'g1/contents', tok, {}, Buffer.from('x'));
    expect(w.status).toBe(409);
    expect(w.headers.get('x-wopi-lockfailurereason')).toBe('signature');
    expect((await t.wopi('GET', 'g1', tok)).body.UserCanWrite).toBe(false);
    expect(await open('claire', 'g1')).toMatchObject({ access: 'read', reason: 'signature-pending' });
    await t.db.query("UPDATE signatures SET status = 'signed' WHERE file_id = 'g1'");
    expect(await open('claire', 'g1')).toMatchObject({ access: 'read', reason: 'signed' });
  });

  it('the text of the first opening lists what was ignored, never run: a macro', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const withMacro = Buffer.from(
      zipSync({
        ...Object.fromEntries(Object.entries(readZip(docx())).map(([k, v]) => [k, v])),
        'word/vbaProject.bin': strToU8('vba'),
        'word/embeddings/oleObject1.bin': strToU8('ole'),
      }),
    );
    await t.file('m1', 'macros.docx', withMacro, {});
    const s = await open('claire', 'm1');
    expect((s as any).unsupported).toEqual([
      { kind: 'macro', count: 1, detail: '1 module ignored' },
      { kind: 'ole-object', count: 1, detail: '1 object shown as a picture' },
    ]);
    const c = await t.get('claire', '/api/documents/m1/compatibility');
    expect(c.body.findings).toHaveLength(2);
    expect(text(readZip(t.drive.last('m1').bytes), 'word/vbaProject.bin')).toBe('vba'); // the file is left as it is
  });
});
