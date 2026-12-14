import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from '../access';
import { Drive, DriveError, type DriveFile } from '../drive';
import { Engine } from '../engine';
import { extOf, kindOfExt, MIME, withoutExt } from '../formats';
import { type SessionRow, Sessions } from '../sessions';
import { Settings } from '../settings';
import { Urns } from '../urns';
import { MB } from '../util';
import { decodeUtf7 } from './utf7';

/** What the controller writes back: WOPI is all about status codes and headers. */
export interface WopiReply {
  status: number;
  headers?: Record<string, string>;
  json?: unknown;
  body?: Buffer;
}

const LOCK_MS = 30 * 60_000;

const fail = (status: number, headers: Record<string, string> = {}): WopiReply => ({ status, headers });

function mapDrive(err: unknown): WopiReply {
  if (err instanceof DriveError) {
    if (err.status === 404) return fail(404);
    if (err.status === 403) return fail(403);
    if (err.status === 413) return fail(413);
    if (err.status === 507) return fail(507);
    return fail(423, { 'X-WOPI-LockFailureReason': 'drive' });
  }
  throw err;
}

/**
 * The WOPI host (CheckFileInfo, GetFile, PutFile, the lock operations, PutRelativeFile, RenameFile): the one
 * protocol the engine speaks to Docs. The engine sends `access_token`; the person behind it, the file and the
 * level are in `sessions`. File bytes pass through: read from Drive, written to Drive, never kept here.
 */
@Injectable()
export class Wopi {
  constructor(
    private readonly db: Db,
    private readonly sessions: Sessions,
    private readonly access: Access,
    private readonly drive: Drive,
    private readonly engine: Engine,
    private readonly settings: Settings,
    private readonly urns: Urns,
  ) {}

  /** The engine's own reachability probe (`Engine.wopiCallback`): a one-byte file for a throwaway token. */
  isEngineTest = (fileId: string, token?: string) =>
    fileId === '__test' && !!token && (this.engine.testTokens.get(token) ?? 0) > Date.now();

  private async signatureLock(fileId: string): Promise<boolean> {
    return (await this.sessions.signatureOf(fileId)) !== null;
  }

  private async lockOf(fileId: string): Promise<string> {
    const { rows } = await this.db.query<{ lock: string }>(
      'SELECT lock FROM wopi_locks WHERE file_id = $1 AND expires_at > now()',
      [fileId],
    );
    return rows[0]?.lock ?? '';
  }

  private async setLock(fileId: string, lock: string): Promise<void> {
    await this.db.query(
      `INSERT INTO wopi_locks (file_id, lock, expires_at) VALUES ($1, $2, now() + $3 * interval '1 millisecond')
       ON CONFLICT (file_id) DO UPDATE SET lock = $2, expires_at = now() + $3 * interval '1 millisecond'`,
      [fileId, lock, LOCK_MS],
    );
  }

  // ---- CheckFileInfo ----

  async checkFileInfo(fileId: string, token?: string): Promise<WopiReply> {
    if (this.isEngineTest(fileId, token)) {
      return {
        status: 200,
        json: {
          BaseFileName: 'test.txt',
          Size: 1,
          OwnerId: 'docs',
          UserId: 'docs',
          Version: '1',
          UserCanWrite: false,
          SupportsLocks: false,
          SupportsUpdate: false,
        },
      };
    }
    const s = await this.sessions.verify(token, fileId);
    this.engine.lastWopiAt = Date.now();
    let file: DriveFile;
    try {
      file = await this.drive.file({ actAs: s.user_id }, fileId);
    } catch (err) {
      return mapDrive(err);
    }
    if (file.trashedAt) return fail(404);
    const canWrite = s.effective === 'edit' && !(await this.signatureLock(fileId));
    const folderEditable =
      canWrite && !!file.folderId && (await this.access.mayEditFolder(s.user_id, file.folderId));
    return {
      status: 200,
      json: {
        BaseFileName: file.name,
        OwnerId: file.ownerId,
        Size: file.size,
        UserId: s.user_id,
        UserFriendlyName: s.user_name,
        Version: String(file.version),
        LastModifiedTime: file.updatedAt,
        UserCanWrite: canWrite,
        ReadOnly: !canWrite,
        UserCanNotWriteRelative: !folderEditable,
        SupportsLocks: true,
        SupportsUpdate: true,
        SupportsRename: true,
        UserCanRename: canWrite,
        DisableExport: false,
        DisablePrint: false,
        IsAnonymousUser: false,
      },
    };
  }

  // ---- GetFile ----

  async getFile(fileId: string, token: string | undefined, itemVersion?: string): Promise<WopiReply> {
    if (this.isEngineTest(fileId, token)) return { status: 200, body: Buffer.from('x') };
    const s = await this.sessions.verify(token, fileId);
    const version = itemVersion && /^\d+$/.test(itemVersion) ? Number(itemVersion) : undefined;
    try {
      const file = await this.drive.file({ actAs: s.user_id }, fileId);
      const bytes = await this.drive.download({ actAs: s.user_id }, fileId, version);
      return { status: 200, body: bytes, headers: { 'X-WOPI-ItemVersion': String(version ?? file.version) } };
    } catch (err) {
      return mapDrive(err);
    }
  }

  // ---- PutFile ----

  async putFile(
    fileId: string,
    token: string | undefined,
    lockHeader: string | undefined,
    body: Buffer,
  ): Promise<WopiReply> {
    const s = await this.sessions.verify(token, fileId);
    if (s.effective !== 'edit') return fail(403);
    if (await this.signatureLock(fileId))
      return fail(409, { 'X-WOPI-Lock': await this.lockOf(fileId), 'X-WOPI-LockFailureReason': 'signature' });
    const current = await this.lockOf(fileId);
    if (current && lockHeader !== current)
      return fail(409, { 'X-WOPI-Lock': current, 'X-WOPI-LockFailureReason': 'lock-mismatch' });
    const admin = await this.settings.admin();
    if (body.length > admin.maxFileSizeMb * MB) return fail(413);
    try {
      const file = await this.drive.file({ actAs: s.user_id }, fileId);
      const saved = await this.drive.uploadVersion(
        { actAs: s.user_id },
        fileId,
        body,
        admin.saveCoalesceSeconds,
        file.name,
      );
      return {
        status: 200,
        headers: { 'X-WOPI-ItemVersion': String(saved.version) },
        json: { LastModifiedTime: saved.updatedAt },
      };
    } catch (err) {
      return mapDrive(err);
    }
  }

  // ---- the POST operations ----

  async operate(
    fileId: string,
    token: string | undefined,
    h: Record<string, string | undefined>,
    body: () => Promise<Buffer>,
  ): Promise<WopiReply> {
    const s = await this.sessions.verify(token, fileId);
    const op = (h['x-wopi-override'] ?? '').toUpperCase();
    const lock = h['x-wopi-lock'];
    switch (op) {
      case 'LOCK':
        return h['x-wopi-oldlock'] !== undefined
          ? this.unlockAndRelock(fileId, lock, h['x-wopi-oldlock'])
          : this.lock(fileId, lock);
      case 'GET_LOCK':
        return { status: 200, headers: { 'X-WOPI-Lock': await this.lockOf(fileId) } };
      case 'REFRESH_LOCK':
        return this.refreshLock(fileId, lock);
      case 'UNLOCK':
        return this.unlock(fileId, lock);
      case 'UNLOCK_AND_RELOCK':
        return this.unlockAndRelock(fileId, lock, h['x-wopi-oldlock']);
      case 'PUT_RELATIVE':
        return this.putRelative(s, h, await body());
      case 'RENAME_FILE':
        return this.rename(s, h['x-wopi-requestedname']);
      default:
        return fail(501);
    }
  }

  private async lock(fileId: string, lock?: string): Promise<WopiReply> {
    if (!lock) return fail(400);
    const current = await this.lockOf(fileId);
    if (current && current !== lock) return fail(409, { 'X-WOPI-Lock': current });
    if (await this.signatureLock(fileId))
      return fail(409, { 'X-WOPI-Lock': current, 'X-WOPI-LockFailureReason': 'signature' });
    await this.setLock(fileId, lock);
    return { status: 200 };
  }

  private async refreshLock(fileId: string, lock?: string): Promise<WopiReply> {
    const current = await this.lockOf(fileId);
    if (!current || current !== lock) return fail(409, { 'X-WOPI-Lock': current });
    await this.setLock(fileId, lock);
    return { status: 200 };
  }

  private async unlock(fileId: string, lock?: string): Promise<WopiReply> {
    const current = await this.lockOf(fileId);
    if (current !== lock) return fail(409, { 'X-WOPI-Lock': current });
    await this.db.query('DELETE FROM wopi_locks WHERE file_id = $1', [fileId]);
    return { status: 200 };
  }

  private async unlockAndRelock(fileId: string, lock?: string, old?: string): Promise<WopiReply> {
    if (!lock) return fail(400);
    const current = await this.lockOf(fileId);
    if (current !== (old ?? '')) return fail(409, { 'X-WOPI-Lock': current });
    await this.setLock(fileId, lock);
    return { status: 200 };
  }

  /** "Save as": a new Drive file next to the first, in the same folder, which the person must edit. */
  private async putRelative(
    s: SessionRow & { effective: string },
    h: Record<string, string | undefined>,
    bytes: Buffer,
  ): Promise<WopiReply> {
    if (s.effective !== 'edit') return fail(501);
    try {
      const file = await this.drive.file({ actAs: s.user_id }, s.file_id);
      if (!file.folderId || !(await this.access.mayEditFolder(s.user_id, file.folderId))) return fail(501);
      const suggested = h['x-wopi-suggestedtarget'] ? decodeUtf7(h['x-wopi-suggestedtarget']) : undefined;
      const relative = h['x-wopi-relativetarget'] ? decodeUtf7(h['x-wopi-relativetarget']) : undefined;
      const wanted =
        relative ?? (suggested?.startsWith('.') ? `${withoutExt(file.name)}${suggested}` : suggested);
      if (!wanted) return fail(400);
      const ext = extOf(wanted);
      const kind = kindOfExt(ext);
      const admin = await this.settings.admin();
      if (!kind || !admin.allowedFormats[kind].includes(ext))
        return fail(400, { 'X-WOPI-ValidRelativeTarget': `${withoutExt(file.name)}.${extOf(file.name)}` });
      if (bytes.length > admin.maxFileSizeMb * MB) return fail(413);
      const siblings = (await this.drive.listFiles({ actAs: s.user_id }, file.folderId)).map((f) => f.name);
      let name = wanted;
      if (siblings.includes(name)) {
        // A relative target that exists is refused (we never overwrite); a suggested one gets a free name.
        let n = 1;
        while (siblings.includes(`${withoutExt(wanted)} (${n}).${ext}`)) n++;
        const free = `${withoutExt(wanted)} (${n}).${ext}`;
        if (relative) return fail(409, { 'X-WOPI-ValidRelativeTarget': free });
        name = free;
      }
      const created = await this.drive.upload(
        { actAs: s.user_id },
        file.folderId,
        name,
        MIME[ext] ?? 'application/octet-stream',
        bytes,
      );
      const t = await this.sessions.mintFor(s, created.id, created.version);
      const wopi = (await this.settings.engine()).wopiHostUrl.replace(/\/$/, '');
      const link = this.urns.link(created.id);
      return {
        status: 200,
        json: {
          Name: created.name,
          Url: `${wopi}/wopi/files/${encodeURIComponent(created.id)}?access_token=${t.accessToken}`,
          HostViewUrl: link,
          HostEditUrl: link,
        },
      };
    } catch (err) {
      return mapDrive(err);
    }
  }

  private async rename(s: SessionRow & { effective: string }, requested?: string): Promise<WopiReply> {
    if (s.effective !== 'edit') return fail(501);
    if (!requested) return fail(400);
    try {
      const file = await this.drive.file({ actAs: s.user_id }, s.file_id);
      const base = decodeUtf7(requested).replace(/[\\/]/g, '').trim();
      if (!base) return fail(400, { 'X-WOPI-InvalidFileNameError': 'empty name' });
      const renamed = await this.drive.rename({ actAs: s.user_id }, s.file_id, `${base}.${extOf(file.name)}`);
      return { status: 200, json: { Name: withoutExt(renamed.name) } };
    } catch (err) {
      return mapDrive(err);
    }
  }
}
