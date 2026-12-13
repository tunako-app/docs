import { createHash, randomBytes } from 'node:crypto';
import { ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access, type Level } from './access';
import { Audit } from './audit';
import { Drive, DriveError, type DriveFile } from './drive';
import { Engine, EngineError } from './engine';
import { extOf, kindOfExt } from './formats';
import { type Finding, findUnsupported } from './office/compat';
import { paragraphDiff } from './office/diff';
import { Settings } from './settings';
import { Urns } from './urns';
import { MB, newId } from './util';

export type AccessMode = 'edit' | 'comment' | 'read';
export type Reason =
  | 'no-right'
  | 'signed'
  | 'signature-pending'
  | 'editors-cap'
  | 'archived-folder'
  | 'mobile'
  | 'compare'
  | 'view-requested'
  | null;

export interface SessionRow {
  id: string;
  file_id: string;
  user_id: string;
  user_name: string;
  color: string;
  access: AccessMode;
  version: number;
  device: string;
  created_at: Date;
  expires_at: Date;
  closed_at: Date | null;
}

const TOKEN_TTL_MS = 3_600_000;
const COLORS = ['#2563eb', '#7c3aed', '#059669', '#d97706', '#dc2626', '#0891b2', '#db2777', '#4d7c0f'];
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export const colorOf = (userId: string): string =>
  COLORS[createHash('sha256').update(userId).digest()[0] % COLORS.length];

export const levelAccess = (level: Level | null): AccessMode =>
  level === 'owner' || level === 'editor' ? 'edit' : level === 'commenter' ? 'comment' : 'read';

const RANK: Record<AccessMode, number> = { read: 0, comment: 1, edit: 2 };

/** The WOPI access tokens: one per tab, bound to a person, a file and a level, one hour, revocable at once. */
@Injectable()
export class Sessions {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly drive: Drive,
    private readonly engine: Engine,
    private readonly settings: Settings,
    private readonly audit: Audit,
    private readonly urns: Urns,
  ) {}

  /** What the signature of this file allows: `signed` and `pending` make it read only. */
  async signatureOf(fileId: string): Promise<{ status: 'pending' | 'signed'; requestUrn: string } | null> {
    const { rows } = await this.db.query<{ status: 'pending' | 'signed'; request_urn: string }>(
      `SELECT status, request_urn FROM signatures WHERE file_id = $1 AND status IN ('pending', 'signed')
       ORDER BY (status = 'signed') DESC, updated_at DESC LIMIT 1`,
      [fileId],
    );
    return rows[0] ? { status: rows[0].status, requestUrn: rows[0].request_urn } : null;
  }

  private async activeEditors(fileId: string): Promise<string[]> {
    const { rows } = await this.db.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM sessions WHERE file_id = $1 AND closed_at IS NULL AND expires_at > now()
         AND access = 'edit'`,
      [fileId],
    );
    return rows.map((r) => r.user_id);
  }

  async open(
    user: { id: string; name: string },
    bearer: string,
    fileId: string,
    req: { mode?: string; device?: string; compareWithVersion?: number; version?: number; language?: string },
  ) {
    const level = await this.access.level(user.id, fileId);
    if (!level) throw new ForbiddenException('you may not view this file');
    const file = await this.fileOrThrow(bearer, fileId);
    const ext = extOf(file.name);
    const kind = kindOfExt(ext);
    const admin = await this.settings.admin();
    if (!kind || !admin.allowedFormats[kind].includes(ext)) {
      throw new HttpError(415, `Docs does not open .${ext || 'files without extension'}`);
    }
    if (file.size > admin.maxFileSizeMb * MB) throw new HttpError(413, 'the file is over the size limit');

    let access = levelAccess(level);
    let reason: Reason = null;
    const degrade = (to: AccessMode, why: Reason) => {
      if (RANK[to] < RANK[access]) {
        access = to;
        reason = why;
      }
    };
    const asked = req.mode ?? 'edit';
    if (asked === 'view') degrade('read', 'view-requested');
    if (asked === 'compare') degrade('read', 'compare');
    if (req.version && req.version !== file.version) degrade('read', 'view-requested');
    if (req.device === 'mobile') degrade('read', 'mobile');
    if (levelAccess(level) !== 'edit' && asked === 'edit' && reason === null) reason = 'no-right';

    const signature = await this.signatureOf(fileId);
    if (signature) degrade('read', signature.status === 'signed' ? 'signed' : 'signature-pending');
    if (access === 'edit' && (await this.folderArchived(bearer, file))) degrade('read', 'archived-folder');
    if (access === 'edit' && admin.maxEditors !== null) {
      const editors = await this.activeEditors(fileId);
      if (!editors.includes(user.id) && editors.length >= admin.maxEditors) degrade('read', 'editors-cap');
    }

    const url = await this.engine.editorUrl(ext, fileId, req.language); // 503 `engine-unavailable` when down
    const token = await this.mint({
      ...user,
      fileId,
      access,
      version: file.version,
      device: req.device ?? 'desktop',
    });
    const unsupported = await this.findings(bearer, file, ext);
    await this.audit.log('document.opened', user.id, this.urns.file(fileId), { access, reason });

    return {
      id: token.sessionId,
      fileUrn: this.urns.file(fileId),
      name: file.name,
      kind,
      version: file.version,
      access,
      reason,
      editor: {
        engine: 'collabora',
        url,
        method: 'POST' as const,
        fields: { access_token: token.accessToken, access_token_ttl: String(token.accessTokenTtl) },
      },
      token: {
        accessToken: token.accessToken,
        expiresAt: token.expiresAt,
        accessTokenTtl: token.accessTokenTtl,
      },
      user: { id: user.id, name: user.name, color: colorOf(user.id) },
      editors: await this.editorsOf(fileId),
      unsupported,
      signature: signature ? { status: signature.status, requestUrn: signature.requestUrn } : null,
      compare:
        asked === 'compare' && req.compareWithVersion
          ? await this.compare(bearer, file, req.compareWithVersion)
          : null,
    };
  }

  private async fileOrThrow(bearer: string, fileId: string): Promise<DriveFile> {
    try {
      const file = await this.drive.file({ bearer }, fileId);
      if (file.trashedAt) throw new NotFoundException('the file is in the trash');
      return file;
    } catch (err) {
      if (err instanceof DriveError) {
        if (err.status === 404) throw new NotFoundException('unknown file');
        if (err.status === 403) throw new ForbiddenException('you may not view this file');
        throw new HttpError(423, 'drive-unavailable');
      }
      throw err;
    }
  }

  private async folderArchived(bearer: string, file: DriveFile): Promise<boolean> {
    if (!file.folderId) return false;
    try {
      return !!(await this.drive.folder({ bearer }, file.folderId)).archived;
    } catch {
      return false;
    }
  }

  /** Findings of this version: kept after the first opening so a reader can show them without a session. */
  async findings(bearer: string, file: DriveFile, ext: string): Promise<Finding[]> {
    const { rows } = await this.db.query<{ findings: Finding[] }>(
      'SELECT findings FROM compat WHERE file_id = $1 AND version = $2',
      [file.id, file.version],
    );
    if (rows[0]) return rows[0].findings;
    try {
      const found = findUnsupported(await this.drive.download({ bearer }, file.id, file.version), ext);
      await this.db.query(
        `INSERT INTO compat (file_id, version, result, findings, name) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [file.id, file.version, found.length ? 'deviations' : 'clean', JSON.stringify(found), file.name],
      );
      return found;
    } catch {
      return [];
    }
  }

  private async compare(bearer: string, file: DriveFile, base: number) {
    try {
      const [now, old] = await Promise.all([
        this.drive.download({ bearer }, file.id, file.version),
        this.drive.download({ bearer }, file.id, base),
      ]);
      const ext = extOf(file.name);
      return { baseVersion: base, ...paragraphDiff(old, now, ext) };
    } catch {
      return { baseVersion: base, additions: 0, deletions: 0 };
    }
  }

  private async mint(p: {
    id: string;
    name: string;
    fileId: string;
    access: AccessMode;
    version: number;
    device: string;
  }) {
    const accessToken = randomBytes(32).toString('base64url');
    const sessionId = newId();
    const expires = new Date(Date.now() + TOKEN_TTL_MS);
    await this.db.query(
      `INSERT INTO sessions (id, file_id, user_id, user_name, color, access, version, device, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        sessionId,
        p.fileId,
        p.id,
        p.name,
        colorOf(p.id),
        p.access,
        p.version,
        p.device,
        hash(accessToken),
        expires,
      ],
    );
    return { sessionId, accessToken, expiresAt: expires.toISOString(), accessTokenTtl: expires.getTime() };
  }

  /** A token for another file of the same person (Save as): same level as the session it comes from. */
  mintFor = (s: SessionRow, fileId: string, version: number) =>
    this.mint({ id: s.user_id, name: s.user_name, fileId, access: s.access, version, device: s.device });

  private async mine(userId: string, id: string): Promise<SessionRow> {
    const { rows } = await this.db.query<SessionRow>('SELECT * FROM sessions WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundException('the session ended');
    if (rows[0].user_id !== userId) throw new ForbiddenException('not your session');
    return rows[0];
  }

  async refresh(userId: string, id: string) {
    const s = await this.mine(userId, id);
    if (s.closed_at) throw new NotFoundException('the session ended');
    const level = await this.access.level(userId, s.file_id);
    if (!level || RANK[levelAccess(level)] < RANK[s.access]) {
      await this.end(id);
      throw new ForbiddenException('your right on this file was withdrawn');
    }
    const accessToken = randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + TOKEN_TTL_MS);
    await this.db.query('UPDATE sessions SET token_hash = $1, expires_at = $2 WHERE id = $3', [
      hash(accessToken),
      expires,
      id,
    ]);
    return { accessToken, expiresAt: expires.toISOString(), accessTokenTtl: expires.getTime() };
  }

  /** Idempotent. The lock is Docs's: it is released when the last session of the file ends. */
  async close(userId: string, id: string): Promise<void> {
    const { rows } = await this.db.query<SessionRow>('SELECT * FROM sessions WHERE id = $1', [id]);
    if (!rows[0]) return;
    if (rows[0].user_id !== userId) throw new ForbiddenException('not your session');
    await this.end(id);
  }

  /** Close by the token itself: what `sendBeacon` from a closing tab can carry. */
  async closeByToken(token: string): Promise<void> {
    const { rows } = await this.db.query<SessionRow>('SELECT * FROM sessions WHERE token_hash = $1', [
      hash(token),
    ]);
    if (rows[0]) await this.end(rows[0].id);
  }

  async end(id: string): Promise<void> {
    const { rows } = await this.db.query<{ file_id: string }>(
      'UPDATE sessions SET closed_at = now() WHERE id = $1 AND closed_at IS NULL RETURNING file_id',
      [id],
    );
    if (rows[0]) await this.releaseIfLast(rows[0].file_id);
  }

  private async releaseIfLast(fileId: string): Promise<void> {
    const { rows } = await this.db.query(
      'SELECT 1 FROM sessions WHERE file_id = $1 AND closed_at IS NULL AND expires_at > now() LIMIT 1',
      [fileId],
    );
    if (rows.length === 0) await this.db.query('DELETE FROM wopi_locks WHERE file_id = $1', [fileId]);
  }

  /** The account is disabled: what was typed is saved by the engine, then every token is cut. */
  async revokeUser(userId: string): Promise<number> {
    const { rows } = await this.db.query<{ file_id: string }>(
      'UPDATE sessions SET closed_at = now() WHERE user_id = $1 AND closed_at IS NULL RETURNING file_id',
      [userId],
    );
    for (const f of new Set(rows.map((r) => r.file_id))) await this.releaseIfLast(f);
    return rows.length;
  }

  async revokeFile(fileId: string): Promise<number> {
    const { rows } = await this.db.query(
      'UPDATE sessions SET closed_at = now() WHERE file_id = $1 AND closed_at IS NULL RETURNING id',
      [fileId],
    );
    await this.db.query('DELETE FROM wopi_locks WHERE file_id = $1', [fileId]);
    return rows.length;
  }

  /**
   * The WOPI side: the session behind a token, for this file, still valid. The right is read again from
   * OpenFGA, so a right withdrawn since the token was minted stops the engine's next call.
   */
  async verify(token: string | undefined, fileId: string): Promise<SessionRow & { effective: AccessMode }> {
    if (!token) throw new UnauthorizedException('no access token');
    const { rows } = await this.db.query<SessionRow>('SELECT * FROM sessions WHERE token_hash = $1', [
      hash(token),
    ]);
    const s = rows[0];
    if (!s || s.closed_at || s.expires_at.getTime() <= Date.now() || s.file_id !== fileId) {
      throw new UnauthorizedException('unknown, expired or revoked token');
    }
    const level = await this.access.level(s.user_id, fileId);
    if (!level) {
      await this.end(s.id);
      throw new UnauthorizedException('the right was withdrawn');
    }
    const effective = RANK[levelAccess(level)] < RANK[s.access] ? levelAccess(level) : s.access;
    return { ...s, effective };
  }

  async editorsOf(fileId: string) {
    const { rows } = await this.db.query<{
      user_id: string;
      user_name: string;
      color: string;
      access: AccessMode;
      since: Date;
    }>(
      `SELECT DISTINCT ON (user_id) user_id, user_name, color, access, created_at AS since FROM sessions
        WHERE file_id = $1 AND closed_at IS NULL AND expires_at > now() ORDER BY user_id, created_at`,
      [fileId],
    );
    return rows.map((r) => ({
      userId: r.user_id,
      name: r.user_name,
      color: r.color,
      access: r.access,
      since: r.since.toISOString(),
    }));
  }
}

/** An HTTP status that Nest has no named exception for (413, 415, 423, 507). */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export { EngineError };
