import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OpenFgaClient } from '@openfga/sdk';
import type { AppId } from '@tunako/contracts';
import {
  buildEvent,
  Db,
  type EventType,
  Fga,
  Nats,
  subjectForType,
  TUNAKO_CONFIG,
  type TunakoConfig,
  TunakoModule,
  type Tuple,
} from '@tunako/nest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { DocsCards } from '../src/cards';
import { DURABLE } from '../src/consumers';
import { DocsController } from '../src/docs.controller';
import { DocsModule } from '../src/docs.module';
import { NO_PREFIX } from '../src/prefix';
import { FakeCrm, FakeDrive, FakeEngine, FakeInvoicerr, FakeSign, SERVICE_TOKEN } from './fakes';

// Real PostgreSQL, NATS JetStream and OpenFGA (the platform stack). A test owns what it creates: a database, a
// stream and an OpenFGA store, thrown away at the end. Drive, Sign, the CRM and Invoicerr are small fakes (fakes.ts);
// the engine is a fake too unless DOCS_ENGINE_LIVE=1 points the app at the real Collabora (see engine.live.spec.ts).
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5132/postgres';
const FGA_URL = process.env.TEST_OPENFGA_URL ?? 'http://127.0.0.1:5180';
const PLATFORM = [
  process.env.PLATFORM_DIR,
  join(__dirname, '../../platform'),
  join(__dirname, '../platform'),
].find((d): d is string => !!d && existsSync(join(d, 'stack/openfga/model.json')));
if (!PLATFORM)
  throw new Error('the platform checkout (stack/openfga/model.json) was not found: set PLATFORM_DIR');
const MODEL = JSON.parse(readFileSync(join(PLATFORM, 'stack/openfga/model.json'), 'utf8'), (_k, v) =>
  v === null ? undefined : v,
);

export const ALL_APPS: AppId[] = [
  'id',
  'home',
  'people',
  'drive',
  'mail',
  'chat',
  'notes',
  'tasks',
  'expenses',
  'crm',
  'sign',
  'docs',
  'vault',
  'devices',
];

export const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor timed out');
};

export interface Reply<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export type TestDocs = Awaited<ReturnType<typeof startDocs>>;

export async function startDocs(
  opts: {
    apps?: AppId[];
    live?: { internalUrl: string; publicUrl: string; wopiHostUrl: string };
    host?: string;
  } = {},
) {
  const id = randomBytes(4).toString('hex');
  const dbName = `docs_test_${id}`;
  const storeName = `docs-test-${id}`;

  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const fgaAdmin = new OpenFgaClient({ apiUrl: FGA_URL });
  const storeId = (await fgaAdmin.createStore({ name: storeName })).id;
  await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).writeAuthorizationModel(MODEL);

  // Tunako ID stand-in: a JWKS endpoint and a key to sign tokens with.
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alias: 'RS256', alg: 'RS256', use: 'sig' };
  const idServer: Server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((r) => idServer.listen(0, '127.0.0.1', r));
  const idUrl = `http://127.0.0.1:${(idServer.address() as AddressInfo).port}`;

  const drive = new FakeDrive('acme');
  const sign = new FakeSign();
  const crm = new FakeCrm();
  const invoicerr = new FakeInvoicerr();
  const engine = new FakeEngine();
  for (const f of [drive, sign, crm, invoicerr, engine]) await f.listen();
  Object.assign(process.env, {
    APP_URL_ID: idUrl,
    APP_URL_DRIVE: drive.url,
    APP_URL_SIGN: sign.url,
    APP_URL_CRM: crm.url,
    DOCS_SERVICE_TOKEN: SERVICE_TOKEN,
    DOCS_SECRET_KEY: 'a-test-secret-key',
  });
  const live = opts.live;
  process.env.DOCS_ENGINE_PUBLIC_URL = live?.publicUrl ?? engine.url;
  process.env.DOCS_ENGINE_INTERNAL_URL = live?.internalUrl ?? engine.url;
  process.env.DOCS_WOPI_HOST_URL = live?.wopiHostUrl ?? 'http://wopi-host.test';

  const module = await Test.createTestingModule({
    imports: [
      TunakoModule.forRoot({
        app: 'docs',
        migrationsDir: join(__dirname, '..', 'migrations'),
        cards: DocsCards,
        config: {
          databaseUrl: ADMIN_URL.replace(/\/postgres$/, `/${dbName}`),
          natsStream: `TEST_${id}`,
          natsSubjectPrefix: `tunakotest${id}`,
          openfgaUrl: FGA_URL,
          openfgaStoreName: storeName,
          oidcJwksUrl: `${idUrl}/jwks`,
          oidcIssuer: idUrl,
          relay: false,
          enabledApps: opts.apps ?? ALL_APPS,
        },
      }),
      DocsModule,
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication();
  app.setGlobalPrefix('api', { exclude: NO_PREFIX });
  await app.listen(0, opts.host ?? '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;

  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  const db = app.get(Db);
  const nats = app.get(Nats);
  const fga = app.get(Fga);
  // What Drive writes in OpenFGA when it creates a file: its owner.
  drive.onCreated = (f) =>
    fga.write([{ user: `user:${f.ownerId}`, relation: 'owner', object: `file:${f.id}` }]);
  void DocsController;

  const token = (userId: string, claims: Record<string, unknown> = {}) =>
    new SignJWT({ name: userId[0].toUpperCase() + userId.slice(1), org: cfg.org, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(cfg.oidcIssuer)
      .setAudience(cfg.oidcResource)
      .setSubject(userId)
      .setExpirationTime('10m')
      .sign(privateKey);

  async function call(
    user: string | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    claims: Record<string, unknown> = {},
  ): Promise<Reply> {
    const h: Record<string, string> = { ...headers };
    if (user) h.Authorization = `Bearer ${await token(user, claims)}`;
    let payload: string | Buffer | undefined;
    if (Buffer.isBuffer(body)) payload = body;
    else if (typeof body === 'string') payload = body;
    else if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${url}${path}`, { method, headers: h, body: payload });
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('json') || ct.startsWith('text/')) {
      const text = await res.text();
      return {
        status: res.status,
        body: ct.includes('json') && text ? JSON.parse(text) : text,
        headers: res.headers,
      };
    }
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
  }

  const org = `organization:${cfg.org}`;
  const t = {
    app,
    url,
    cfg,
    db,
    nats,
    fga,
    token,
    call,
    org,
    drive,
    sign,
    crm,
    invoicerr,
    engine,
    idUrl,
    get: (user: string | null, path: string) => call(user, 'GET', path),
    post: (user: string | null, path: string, body?: unknown) => call(user, 'POST', path, body ?? {}),
    patch: (user: string | null, path: string, body: unknown) => call(user, 'PATCH', path, body),
    put: (user: string | null, path: string, body: unknown) => call(user, 'PUT', path, body),
    del: (user: string | null, path: string) => call(user, 'DELETE', path),
    /** Members of the organization, plus admins. */
    async seedOrg(members: string[], admins: string[] = []) {
      await fga.write([
        ...members.map((u) => ({ user: `user:${u}`, relation: 'member', object: org })),
        ...admins.map((u) => ({ user: `user:${u}`, relation: 'admin', object: org })),
      ]);
    },
    /** A Drive file and the rights on it, as Drive's OpenFGA tuples would give them. */
    async file(
      id: string,
      name: string,
      bytes: Buffer,
      rights: Partial<Record<'owner' | 'editor' | 'commenter' | 'reader', string[]>> = {},
    ) {
      const owner = rights.owner?.[0] ?? 'claire';
      const f = drive.put(id, name, bytes, owner);
      const tuples: Tuple[] = [{ user: 'folder:space-claire', relation: 'parent', object: `file:${id}` }];
      for (const [relation, users] of Object.entries({ owner: [owner], ...rights }))
        for (const u of users ?? []) tuples.push({ user: `user:${u}`, relation, object: `file:${id}` });
      await fga.write(tuples);
      return f;
    },
    grant: (tuples: Tuple[]) => fga.write(tuples),
    /** The events this app stored in its outbox, oldest first. */
    async outbox(
      type?: string,
    ): Promise<Array<{ type: string; subject: string; data: any; actor: string; id: string }>> {
      const { rows } = await db.query<{ envelope: any }>('SELECT envelope FROM outbox ORDER BY seq');
      return rows
        .map((r) => ({
          type: r.envelope.type,
          subject: r.envelope.subject,
          data: r.envelope.data,
          actor: r.envelope.tunakoactor,
          id: r.envelope.id,
        }))
        .filter((e) => !type || e.type === type);
    },
    /** What another app publishes: straight into the stream, where the consumer reads it. */
    async publish(type: EventType, subject: string, data: unknown, actor = 'system') {
      const event = buildEvent({
        org: cfg.org,
        app: type.split('.')[2],
        type,
        subject,
        actor,
        data: data as never,
      });
      const { js } = await nats.ready();
      await js.publish(subjectForType(type, cfg.natsSubjectPrefix), JSON.stringify(event), {
        msgID: event.id,
      });
      return event;
    },
    async drained() {
      const { jsm } = await nats.ready();
      const last = (await jsm.streams.info(cfg.natsStream)).state.last_seq;
      await waitFor(async () => {
        const i = await jsm.consumers.info(cfg.natsStream, DURABLE);
        return i.num_pending === 0 && i.num_ack_pending === 0 && i.delivered.stream_seq >= last;
      });
    },
    /** A WOPI call, the way the engine makes it: the token in the query, headers as the protocol writes them. */
    async wopi(
      method: string,
      path: string,
      token: string | undefined,
      headers: Record<string, string> = {},
      body?: Buffer,
    ): Promise<Reply> {
      const q = token === undefined ? '' : `?access_token=${encodeURIComponent(token)}`;
      const res = await fetch(`${url}/wopi/files/${path}${q}`, { method, headers, body: body });
      const ct = res.headers.get('content-type') ?? '';
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        status: res.status,
        body: ct.includes('json') && buf.length ? JSON.parse(buf.toString()) : buf,
        headers: res.headers,
      };
    },
    async stop() {
      await app.close();
      for (const f of [drive, sign, crm, invoicerr, engine]) await f.close();
      await new Promise<void>((r) => idServer.close(() => r()));
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
      await fgaAdmin.deleteStore({ storeId }).catch(() => undefined);
      const { jsm } = await nats.ready().catch(() => ({ jsm: null }));
      await jsm?.streams.delete(cfg.natsStream).catch(() => undefined);
    },
  };
  return t;
}
