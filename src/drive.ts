import { Inject, Injectable, Logger } from '@nestjs/common';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

export interface DriveFile {
  id: string;
  urn: string;
  name: string;
  ownerId: string;
  mimeType: string;
  size: number;
  folderId?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  trashedAt?: string | null;
  favorite?: boolean;
}

export interface DriveVersion {
  version: number;
  size: number;
  label?: string | null;
  createdAt: string;
  createdBy: string;
}

export interface DriveFolder {
  id: string;
  urn: string;
  name: string;
  parentId?: string | null;
  ownerId?: string | null;
  path?: string;
  archived?: boolean;
  spaceKind?: string;
}

export interface SharedItem {
  kind: 'file' | 'folder';
  file?: DriveFile;
  share?: { sharedBy: string; sharedAt: string; role: string };
}

export class DriveError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Who Drive acts for: the person's own bearer, or Docs's service account on behalf of a user (`act-as`). */
export type Caller = { bearer: string } | { actAs: string } | { service: true };

/**
 * Drive's REST API (`openapi/drive.yaml`). Docs has no file bytes and no copy of the versions: everything goes
 * through here. A person's call carries their own token, so Drive's rules decide; a WOPI save, which comes long
 * after the person's own token expired, uses DOCS_SERVICE_TOKEN (an ID service account with the app role
 * `drive:act-as`) and `X-Tunako-Act-As`, so Drive writes the person as the author of the version.
 */
@Injectable()
export class Drive {
  private readonly log = new Logger('Drive');

  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  private headers(who: Caller): Record<string, string> {
    if ('bearer' in who) return { Authorization: who.bearer };
    const token = process.env.DOCS_SERVICE_TOKEN;
    if (!token) throw new DriveError(503, 'DOCS_SERVICE_TOKEN is not set: Docs cannot act for a user');
    return 'actAs' in who
      ? { Authorization: `Bearer ${token}`, 'X-Tunako-Act-As': who.actAs }
      : { Authorization: `Bearer ${token}` };
  }

  private async req(who: Caller, method: string, path: string, body?: unknown): Promise<Response> {
    const isForm = body instanceof FormData;
    let res: Response;
    try {
      res = await fetch(`${this.cfg.appUrls.drive.replace(/\/$/, '')}${path}`, {
        method,
        headers: {
          ...this.headers(who),
          ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      if (err instanceof DriveError) throw err;
      this.log.warn(`Drive is not reachable: ${(err as Error).message}`);
      throw new DriveError(423, 'Drive is unavailable');
    }
    if (!res.ok) throw new DriveError(res.status, `Drive answered ${res.status} on ${method} ${path}`);
    return res;
  }

  private async json<T>(who: Caller, method: string, path: string, body?: unknown): Promise<T> {
    return (await this.req(who, method, path, body)).json() as Promise<T>;
  }

  private id = (s: string) => encodeURIComponent(s);

  file = (who: Caller, id: string) => this.json<DriveFile>(who, 'GET', `/api/files/${this.id(id)}`);

  async download(who: Caller, id: string, version?: number): Promise<Buffer> {
    const path = version
      ? `/api/files/${this.id(id)}/versions/${version}/download`
      : `/api/files/${this.id(id)}/download`;
    return Buffer.from(await (await this.req(who, 'GET', path)).arrayBuffer());
  }

  versions = (who: Caller, id: string) =>
    this.json<DriveVersion[]>(who, 'GET', `/api/files/${this.id(id)}/versions`);

  /** A new version; with `coalesceSeconds` Drive may replace the same person's last save instead (no event). */
  uploadVersion(who: Caller, id: string, bytes: Buffer, coalesceSeconds: number, name = 'document') {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(bytes)]), name);
    const query = coalesceSeconds > 0 ? `?coalesceSeconds=${coalesceSeconds}` : '';
    return this.json<DriveFile>(who, 'POST', `/api/files/${this.id(id)}/versions${query}`, form);
  }

  upload(who: Caller, folderId: string | undefined, name: string, mime: string, bytes: Buffer) {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(bytes)], { type: mime }), name);
    form.set('name', name);
    if (folderId) form.set('folderId', folderId);
    return this.json<DriveFile>(who, 'POST', '/api/files/upload', form);
  }

  rename = (who: Caller, id: string, name: string) =>
    this.json<DriveFile>(who, 'PATCH', `/api/files/${this.id(id)}`, { name });

  folder = (who: Caller, id: string) => this.json<DriveFolder>(who, 'GET', `/api/folders/${this.id(id)}`);

  async personalSpace(who: Caller): Promise<DriveFolder> {
    const spaces = await this.json<DriveFolder[]>(who, 'GET', '/api/spaces');
    const mine = spaces.find((s) => s.spaceKind === 'personal');
    if (!mine) throw new DriveError(404, 'no personal space in Drive');
    return mine;
  }

  recents = (who: Caller, limit: number) => this.json<DriveFile[]>(who, 'GET', `/api/recents?limit=${limit}`);
  favorites = (who: Caller) => this.json<DriveFile[]>(who, 'GET', '/api/favorites');
  sharedWithMe = (who: Caller) => this.json<SharedItem[]>(who, 'GET', '/api/shared-with-me');
  listFiles = (who: Caller, folderId: string) =>
    this.json<DriveFile[]>(who, 'GET', `/api/files?folderId=${this.id(folderId)}`);

  async share(who: Caller, fileId: string, userId: string, role: string): Promise<void> {
    await this.req(who, 'POST', `/api/files/${this.id(fileId)}/shares`, { userId, role });
  }
}
