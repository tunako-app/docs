import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeJwt } from 'jose';

export const SERVICE_TOKEN = 'service-token-of-docs';

export interface FakeVersion {
  version: number;
  bytes: Buffer;
  createdBy: string;
  createdAt: Date;
  label: string | null;
}

export interface FakeFile {
  id: string;
  name: string;
  ownerId: string;
  folderId: string;
  mimeType: string;
  versions: FakeVersion[];
  trashedAt: Date | null;
  favorite: boolean;
}

/** A small HTTP server that plays one app of the suite: routes by method and path, records what it was asked. */
export abstract class FakeApp {
  calls: Array<{ method: string; path: string; headers: Record<string, string>; body: Buffer }> = [];
  offline = false;
  readonly server: Server;
  url = '';

  constructor() {
    this.server = createServer(async (req, res) => {
      if (this.offline) return void req.socket.destroy();
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const u = new URL(req.url ?? '/', 'http://x');
      this.calls.push({
        method: req.method ?? 'GET',
        path: u.pathname + u.search,
        headers: req.headers as Record<string, string>,
        body,
      });
      await this.handle(req, res, u, body);
    });
  }

  abstract handle(req: IncomingMessage, res: ServerResponse, u: URL, body: Buffer): unknown;

  json(res: ServerResponse, status: number, body?: unknown): undefined {
    res.statusCode = status;
    if (body !== undefined) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    } else res.end();
    return undefined;
  }

  async listen(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close = () => new Promise<void>((r) => this.server.close(() => r()));
}

/** Who a call is for: the `act-as` user when the service account sends the header, else the bearer's `sub`. */
export function actorOf(req: IncomingMessage): { actor: string; viaService: boolean } | null {
  const auth = (req.headers.authorization ?? '').replace(/^Bearer /, '');
  const actAs = req.headers['x-tunako-act-as'];
  if (actAs) return auth === SERVICE_TOKEN ? { actor: String(actAs), viaService: true } : null;
  if (auth === SERVICE_TOKEN) return { actor: 'service', viaService: true };
  try {
    return { actor: decodeJwt(auth).sub ?? '', viaService: false };
  } catch {
    return null;
  }
}

/** Drive as `openapi/drive.yaml` describes it, for the calls Docs makes: files, versions, coalescing, locks, act-as. */
export class FakeDrive extends FakeApp {
  files = new Map<string, FakeFile>();
  folders = new Map<
    string,
    { id: string; urn: string; name: string; archived?: boolean; spaceKind?: string }
  >();
  shares: Array<{ file: string; userId: string; role: string; actor: string }> = [];
  /** A `readOnly` lock stands on these files: a new version is 423. */
  readOnly = new Set<string>();
  recents: string[] = [];
  sharedWith: Array<{ file: string; sharedBy: string; sharedAt: string; role: string }> = [];
  quotaFull = false;
  /** Called with each file Drive creates: what Drive does in OpenFGA (the owner and parent tuples). */
  onCreated: ((f: FakeFile) => Promise<void>) | null = null;

  constructor(private readonly org: string) {
    super();
    this.folders.set('space-claire', {
      id: 'space-claire',
      urn: `urn:tunako:${org}:drive:folder:space-claire`,
      name: 'Espace de Claire',
      spaceKind: 'personal',
    });
  }

  put(id: string, name: string, bytes: Buffer, owner = 'claire', folderId = 'space-claire'): FakeFile {
    const f: FakeFile = {
      id,
      name,
      ownerId: owner,
      folderId,
      mimeType: 'application/octet-stream',
      versions: [
        { version: 1, bytes, createdBy: owner, createdAt: new Date(Date.now() - 3_600_000), label: null },
      ],
      trashedAt: null,
      favorite: false,
    };
    this.files.set(id, f);
    return f;
  }

  meta(f: FakeFile) {
    const v = f.versions[f.versions.length - 1];
    return {
      id: f.id,
      urn: `urn:tunako:${this.org}:drive:file:${f.id}`,
      name: f.name,
      ownerId: f.ownerId,
      mimeType: f.mimeType,
      size: v.bytes.length,
      folderId: f.folderId,
      version: v.version,
      createdAt: f.versions[0].createdAt.toISOString(),
      updatedAt: v.createdAt.toISOString(),
      trashedAt: f.trashedAt?.toISOString() ?? null,
      favorite: f.favorite,
    };
  }

  last = (id: string) => (this.files.get(id) as FakeFile).versions.at(-1) as FakeVersion;

  async handle(req: IncomingMessage, res: ServerResponse, u: URL, body: Buffer): Promise<undefined> {
    const who = actorOf(req);
    if (!who) return this.json(res, req.headers['x-tunako-act-as'] ? 403 : 401);
    const m = (re: RegExp) => re.exec(u.pathname);
    const method = req.method;
    let x: RegExpExecArray | null;

    if (u.pathname === '/api/spaces')
      return this.json(
        res,
        200,
        [...this.folders.values()].filter((f) => f.spaceKind),
      );
    if ((x = m(/^\/api\/folders\/([^/]+)$/))) {
      const f = this.folders.get(x[1]);
      return f ? this.json(res, 200, f) : this.json(res, 404);
    }
    if (u.pathname === '/api/recents')
      return this.json(
        res,
        200,
        this.recents
          .map((id) => this.files.get(id))
          .filter(Boolean)
          .map((f) => this.meta(f as FakeFile)),
      );
    if (u.pathname === '/api/favorites')
      return this.json(
        res,
        200,
        [...this.files.values()].filter((f) => f.favorite).map((f) => this.meta(f)),
      );
    if (u.pathname === '/api/shared-with-me')
      return this.json(
        res,
        200,
        this.sharedWith.map((s) => ({
          kind: 'file',
          file: this.meta(this.files.get(s.file) as FakeFile),
          share: { sharedBy: s.sharedBy, sharedAt: s.sharedAt, role: s.role },
        })),
      );

    if (u.pathname === '/api/files' && method === 'GET') {
      const folder = u.searchParams.get('folderId');
      return this.json(
        res,
        200,
        [...this.files.values()]
          .filter((f) => !f.trashedAt && (!folder || f.folderId === folder))
          .map((f) => this.meta(f)),
      );
    }
    if (u.pathname === '/api/files/upload' && method === 'POST') {
      if (this.quotaFull) return this.json(res, 507);
      const form = await new Request('http://x/', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type'] ?? '' },
        body,
      }).formData();
      const file = form.get('file') as File;
      const id = `new-${randomBytes(3).toString('hex')}`;
      const folder = String(form.get('folderId') || 'space-claire');
      const f = this.put(
        id,
        String(form.get('name') || file.name),
        Buffer.from(await file.arrayBuffer()),
        who.actor,
        folder,
      );
      await this.onCreated?.(f);
      return this.json(res, 201, this.meta(f));
    }
    if ((x = m(/^\/api\/files\/([^/]+)$/))) {
      const f = this.files.get(x[1]);
      if (!f) return this.json(res, 404);
      if (method === 'GET') return this.json(res, 200, this.meta(f));
      if (method === 'PATCH') {
        f.name = JSON.parse(body.toString()).name;
        return this.json(res, 200, this.meta(f));
      }
    }
    if ((x = m(/^\/api\/files\/([^/]+)\/download$/))) {
      const f = this.files.get(x[1]);
      return f ? this.bytes(res, this.last(f.id).bytes) : this.json(res, 404);
    }
    if ((x = m(/^\/api\/files\/([^/]+)\/versions\/(\d+)\/download$/))) {
      const v = this.files.get(x[1])?.versions.find((v) => v.version === Number(x?.[2]));
      return v ? this.bytes(res, v.bytes) : this.json(res, 404);
    }
    if ((x = m(/^\/api\/files\/([^/]+)\/versions$/))) {
      const f = this.files.get(x[1]);
      if (!f) return this.json(res, 404);
      if (method === 'GET')
        return this.json(
          res,
          200,
          [...f.versions].reverse().map((v) => ({
            version: v.version,
            size: v.bytes.length,
            label: v.label,
            createdAt: v.createdAt.toISOString(),
            createdBy: v.createdBy,
          })),
        );
      if (this.readOnly.has(f.id)) return this.json(res, 423);
      if (this.quotaFull) return this.json(res, 507);
      const form = await new Request('http://x/', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type'] ?? '' },
        body,
      }).formData();
      const bytes = Buffer.from(await (form.get('file') as File).arrayBuffer());
      const last = this.last(f.id);
      const coalesce = Number(u.searchParams.get('coalesceSeconds') ?? 0);
      // Same person, within the window, no label: the bytes replace the last version instead of adding one.
      if (
        coalesce > 0 &&
        last.createdBy === who.actor &&
        !last.label &&
        Date.now() - last.createdAt.getTime() < coalesce * 1000
      ) {
        last.bytes = bytes;
        last.createdAt = new Date();
      } else
        f.versions.push({
          version: last.version + 1,
          bytes,
          createdBy: who.actor,
          createdAt: new Date(),
          label: null,
        });
      return this.json(res, 201, this.meta(f));
    }
    if ((x = m(/^\/api\/files\/([^/]+)\/shares$/)) && method === 'POST') {
      const b = JSON.parse(body.toString());
      if (who.actor !== this.files.get(x[1])?.ownerId) return this.json(res, 403);
      this.shares.push({ file: x[1], userId: b.userId, role: b.role, actor: who.actor });
      return this.json(res, 204);
    }
    return this.json(res, 404, { path: u.pathname });
  }

  private bytes(res: ServerResponse, b: Buffer): undefined {
    res.setHeader('content-type', 'application/octet-stream');
    res.end(b);
    return undefined;
  }
}

/** Sign's `POST /api/requests`: remembers the body, answers a draft, replays the first one for the same key. */
export class FakeSign extends FakeApp {
  drafts = new Map<string, { id: string; urn: string; body: any }>();
  refuse: number | null = null;

  handle(req: IncomingMessage, res: ServerResponse, u: URL, body: Buffer): undefined {
    if (u.pathname === '/api/requests' && req.method === 'POST') {
      if (this.refuse) return this.json(res, this.refuse);
      const b = JSON.parse(body.toString());
      const first = this.drafts.get(b.idempotencyKey);
      if (first) return this.json(res, 201, { id: first.id, urn: first.urn });
      const id = `req${this.drafts.size + 1}`;
      const d = { id, urn: `urn:tunako:acme:sign:signrequest:${id}`, body: b };
      this.drafts.set(b.idempotencyKey, d);
      return this.json(res, 201, { id, urn: d.urn, status: 'draft' });
    }
    this.json(res, 404);
  }
}

/** The CRM's merge data for an opportunity. */
export class FakeCrm extends FakeApp {
  opportunities = new Map<
    string,
    { fields: Record<string, string>; contacts?: unknown[]; lines?: unknown[] }
  >();
  forbid = new Set<string>();

  handle(_req: IncomingMessage, res: ServerResponse, u: URL): undefined {
    const m = /^\/api\/opportunities\/([^/]+)\/merge-data$/.exec(u.pathname);
    if (!m) return this.json(res, 404);
    if (this.forbid.has(m[1])) return this.json(res, 403);
    const o = this.opportunities.get(m[1]);
    return o ? this.json(res, 200, o) : this.json(res, 404);
  }
}

/** Invoicerr's REST API as far as the connector uses it: clients (paged), and the invoice `save-draft` action. */
export class FakeInvoicerr extends FakeApp {
  created: any[] = [];
  clients: Array<{ id: string; name: string }> = [];
  status = 201;

  handle(req: IncomingMessage, res: ServerResponse, u: URL, body: Buffer): undefined {
    if (!req.headers['x-api-key']) return this.json(res, 401);
    if (u.pathname === '/api/clients' && req.method === 'GET')
      return this.json(res, 200, { pageCount: 1, clients: this.clients });
    if (u.pathname === '/api/clients' && req.method === 'POST') {
      const c = { id: `cl-${this.clients.length + 1}`, name: JSON.parse(body.toString()).name };
      this.clients.push(c);
      return this.json(res, 201, c);
    }
    if (u.pathname === '/api/documents/types/invoice/actions/save-draft' && req.method === 'POST') {
      if (this.status !== 201) return this.json(res, this.status, { message: 'no' });
      this.created.push(JSON.parse(body.toString()));
      const n = this.created.length;
      return this.json(res, 201, { document: { id: `inv-${n}`, displayNumber: `F-2026-00${n}` } });
    }
    return this.json(res, 404);
  }
}

/** The editing engine's three doors Docs uses: discovery, capabilities, conversion, and the WOPI access check. */
export class FakeEngine extends FakeApp {
  converts: Array<{ to: string; name: string; options: string | null; size: number }> = [];

  async handle(req: IncomingMessage, res: ServerResponse, u: URL, body: Buffer): Promise<undefined> {
    if (u.pathname === '/hosting/discovery') {
      const exts = ['docx', 'odt', 'rtf', 'txt', 'xlsx', 'ods', 'csv', 'pptx', 'odp'];
      res.setHeader('content-type', 'text/xml');
      res.end(
        `<wopi-discovery><net-zone name="external-http">${exts
          .map(
            (e) =>
              `<app name="x"><action default="true" ext="${e}" name="edit" urlsrc="${this.url}/browser/abc123/cool.html?"/></app>`,
          )
          .join('')}</net-zone></wopi-discovery>`,
      );
      return undefined;
    }
    if (u.pathname === '/hosting/capabilities') return this.json(res, 200, { productVersion: '25.04.7.1' });
    if (u.pathname.startsWith('/cool/convert-to/') && req.method === 'POST') {
      const form = await new Request('http://x/', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type'] ?? '' },
        body,
      }).formData();
      const file = form.get('data') as File;
      const to = u.pathname.split('/').pop() as string;
      this.converts.push({
        to,
        name: file.name,
        options: (form.get('options') as string | null) ?? null,
        size: file.size,
      });
      res.end(
        to === 'pdf'
          ? Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\n')
          : Buffer.from(await file.arrayBuffer()),
      );
      return undefined;
    }
    if (u.pathname === '/hosting/wopiAccessCheck' && req.method === 'POST') {
      const url = JSON.parse(body.toString()).callbackUrl as string;
      const r = await fetch(url).catch(() => null);
      return this.json(res, 200, { status: r?.ok ? 'Ok' : 'UnspecifiedError' });
    }
    return this.json(res, 404);
  }
}
