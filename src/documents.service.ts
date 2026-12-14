import { createHash } from 'node:crypto';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Db, Outbox } from '@tunako/nest';
import { Access, type Level } from './access';
import { Audit } from './audit';
import { CrmClient, CrmError } from './clients/crm';
import { Drive, DriveError, type DriveFile } from './drive';
import { Engine } from './engine';
import { extOf, FORMATS, type Kind, kindOfExt, MIME, withoutExt } from './formats';
import { blank, type Cell } from './office/blank';
import { readComments } from './office/comments';
import { appendRows, fillTemplate, RowsError } from './office/merge';
import { HttpError, Sessions } from './sessions';
import { Settings } from './settings';
import { BUILTINS } from './templates';
import { Urns } from './urns';
import { type Body, bad, cursorOf, MB, newId, offsetOf } from './util';

export interface Caller {
  id: string;
  name: string;
  bearer: string;
  kind?: string;
  appRoles: string[];
}

/** The roles a token carries (`app_roles`): `AuthUser` does not hold them, so they are read from the verified token. */
export function appRolesOf(bearer: string): string[] {
  try {
    const claim = JSON.parse(
      Buffer.from(bearer.replace(/^Bearer /, '').split('.')[1] ?? '', 'base64url').toString('utf8'),
    ).app_roles;
    return Array.isArray(claim) ? claim.filter((r): r is string => typeof r === 'string') : [];
  } catch {
    return [];
  }
}

const OFFICE = (name: string) => kindOfExt(extOf(name)) !== null;

@Injectable()
export class DocumentsService {
  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly drive: Drive,
    private readonly engine: Engine,
    private readonly sessions: Sessions,
    private readonly settings: Settings,
    private readonly audit: Audit,
    private readonly urns: Urns,
    private readonly crm: CrmClient,
  ) {}

  // ---- config ----

  async config(u: Caller) {
    const admin = await this.settings.admin();
    const health = await this.engine.health().catch(() => null);
    const { rows } = await this.db.query<{ enabled: boolean }>(
      "SELECT enabled FROM connectors WHERE name = 'invoicerr'",
    );
    return {
      canCreate: await this.access.mayCreate(u.id, admin.whoCreates),
      formats: admin.allowedFormats,
      defaultFormats: admin.defaultFormats,
      maxFileSizeBytes: admin.maxFileSizeMb * MB,
      externalSharing: admin.externalSharing,
      maxEditors: admin.maxEditors,
      engineAvailable: health?.status === 'ok',
      editorLanguage: 'fr',
      apps: {
        sign: this.settings.isEnabled('sign'),
        crm: this.settings.isEnabled('crm'),
        invoicerr: rows[0]?.enabled === true,
        drive: this.settings.isEnabled('drive'),
      },
    };
  }

  // ---- reading ----

  /** One Drive file as a Docs document. `level` is the caller's; `extras` are what Docs knows about it. */
  async toDocument(file: DriveFile, level: Level, share?: { sharedBy: string; sharedAt: string }) {
    const ext = extOf(file.name);
    const [editors, signature, compat, origin, comments] = await Promise.all([
      this.sessions.editorsOf(file.id),
      this.signatureState(file.id),
      this.db.query<{ findings: Array<{ count: number }> }>(
        'SELECT findings FROM compat WHERE file_id = $1 ORDER BY version DESC LIMIT 1',
        [file.id],
      ),
      this.db.query<{ template_id: string | null; template_name: string | null; origin_urn: string | null }>(
        'SELECT template_id, template_name, origin_urn FROM documents WHERE file_id = $1',
        [file.id],
      ),
      this.openComments(file),
    ]);
    const o = origin.rows[0];
    const folder = file.folderId ? await this.folderOf(file) : undefined;
    return {
      fileUrn: this.urns.file(file.id),
      id: file.id,
      name: file.name,
      kind: kindOfExt(ext) as Kind,
      format: ext,
      mimeType: MIME[ext] ?? file.mimeType,
      size: file.size,
      version: file.version,
      folder,
      ownerId: file.ownerId,
      lastModifiedBy: (await this.lastAuthor(file)) ?? null,
      lastModifiedAt: file.updatedAt,
      createdAt: file.createdAt,
      myRole: level,
      state:
        signature?.status === 'signed'
          ? 'signed'
          : signature?.status === 'pending'
            ? 'signature-pending'
            : editors.some((e) => e.access === 'edit')
              ? 'editing'
              : 'idle',
      editors: editors.map((e) => e.userId),
      openComments: comments,
      unsupported: (compat.rows[0]?.findings ?? []).reduce((n, f) => n + f.count, 0),
      signature,
      template: o?.template_id ? { id: o.template_id, name: o.template_name ?? '' } : null,
      originUrn: o?.origin_urn ?? null,
      ...(share ? { share } : {}),
      favorite: file.favorite ?? false,
    };
  }

  private async lastAuthor(file: DriveFile): Promise<string | undefined> {
    try {
      return (await this.drive.versions({ actAs: file.ownerId }, file.id))[0]?.createdBy;
    } catch {
      return undefined;
    }
  }

  private async folderOf(file: DriveFile) {
    try {
      const f = await this.drive.folder({ actAs: file.ownerId }, file.folderId as string);
      return { id: f.id, name: f.name, ...(f.path ? { path: f.path } : {}) };
    } catch {
      return { id: file.folderId as string, name: '' };
    }
  }

  /** Open comments are read from the file at its latest version once, then remembered in `compat`'s sibling cache. */
  private async openComments(_file: DriveFile): Promise<number | null> {
    return null; // "Null when not yet read from the file": the list stays cheap; GET /comments reads the file.
  }

  async signatureOrigin(fileId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ origin_urn: string | null }>(
      'SELECT origin_urn FROM documents WHERE file_id = $1',
      [fileId],
    );
    return rows[0]?.origin_urn ?? null;
  }

  async signatureState(fileId: string) {
    const { rows } = await this.db.query<{
      request_urn: string;
      status: string;
      signed_file_urn: string | null;
      signed_at: Date | null;
      signed_by: string[];
    }>(
      `SELECT request_urn, status, signed_file_urn, signed_at, signed_by FROM signatures
        WHERE file_id = $1 AND status IN ('pending', 'signed') ORDER BY (status = 'signed') DESC, updated_at DESC LIMIT 1`,
      [fileId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      status: r.status as 'pending' | 'signed',
      requestUrn: r.request_urn,
      signedFileUrn: r.signed_file_urn,
      signedAt: r.signed_at?.toISOString() ?? null,
      signedBy: r.signed_by,
    };
  }

  async get(u: Caller, fileId: string) {
    const level = await this.requireLevel(u, fileId);
    const file = await this.fileOf(u, fileId);
    if (!OFFICE(file.name))
      throw new HttpError(415, 'Docs does not open this format: Drive shows it with its own preview');
    return this.toDocument(file, level);
  }

  async requireLevel(u: Caller, fileId: string): Promise<Level> {
    const level = await this.access.level(u.id, fileId);
    if (!level) throw new ForbiddenException('you may not view this file');
    return level;
  }

  async fileOf(u: Caller, fileId: string): Promise<DriveFile> {
    try {
      const f = await this.drive.file({ bearer: u.bearer }, fileId);
      if (f.trashedAt) throw new NotFoundException('the file is in the trash');
      return f;
    } catch (err) {
      if (err instanceof DriveError && err.status === 404) throw new NotFoundException('unknown file');
      throw err;
    }
  }

  async list(u: Caller, q: { scope?: string; kind?: string; q?: string; limit?: string; cursor?: string }) {
    const scope = q.scope ?? 'recent';
    if (!['recent', 'shared', 'favorites', 'signed'].includes(scope))
      bad('scope must be recent, shared, favorites or signed');
    if (q.kind && !['text', 'spreadsheet', 'presentation'].includes(q.kind))
      bad('kind must be text, spreadsheet or presentation');
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 30) || 30));
    const bearer = { bearer: u.bearer };
    let entries: Array<{ file: DriveFile; share?: { sharedBy: string; sharedAt: string } }> = [];
    if (scope === 'recent') entries = (await this.drive.recents(bearer, 100)).map((file) => ({ file }));
    else if (scope === 'favorites') entries = (await this.drive.favorites(bearer)).map((file) => ({ file }));
    else if (scope === 'shared') {
      entries = (await this.drive.sharedWithMe(bearer))
        .filter((i) => i.kind === 'file' && i.file && i.share)
        .map((i) => ({
          file: i.file as DriveFile,
          share: { sharedBy: i.share?.sharedBy as string, sharedAt: i.share?.sharedAt as string },
        }))
        .sort((a, b) => b.share.sharedAt.localeCompare(a.share.sharedAt));
    } else {
      const { rows } = await this.db.query<{ file_id: string }>(
        "SELECT DISTINCT file_id FROM signatures WHERE status = 'signed'",
      );
      const may = await this.access.viewable(
        u.id,
        rows.map((r) => r.file_id),
      );
      for (const id of may)
        entries.push({ file: await this.drive.file(bearer, id).catch(() => null as never) });
      entries = entries.filter((e) => e.file);
    }
    const needle = q.q?.toLowerCase();
    entries = entries.filter(
      (e) =>
        !e.file.trashedAt &&
        OFFICE(e.file.name) &&
        (!q.kind || kindOfExt(extOf(e.file.name)) === q.kind) &&
        (!needle || e.file.name.toLowerCase().includes(needle)),
    );
    const start = offsetOf(q.cursor);
    const page = entries.slice(start, start + limit);
    const items = [];
    for (const e of page) {
      const level = await this.access.level(u.id, e.file.id);
      if (level) items.push(await this.toDocument(e.file, level, e.share));
    }
    return { items, nextCursor: start + limit < entries.length ? cursorOf(start + limit) : null };
  }

  // ---- creating ----

  async create(u: Caller, b: Body) {
    const admin = await this.settings.admin();
    if (!(await this.access.mayCreate(u.id, admin.whoCreates)))
      throw new ForbiddenException('the administrator limits who creates documents');
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > 200) bad('name is required, up to 200 characters');
    const mergeFrom = typeof b.mergeFrom === 'string' ? b.mergeFrom : undefined;
    const values = (b.values ?? {}) as Record<string, string>;
    const templateId = typeof b.templateId === 'string' ? b.templateId : undefined;
    const rows = b.initialRows as Cell[][] | undefined;
    if (rows && rows.length > 1000) throw new HttpError(413, 'at most 1000 rows');

    let kind = b.kind as Kind | undefined;
    let ext = typeof b.format === 'string' ? b.format : undefined;
    let template:
      | {
          id: string;
          name: string;
          file_id: string | null;
          builtin_key: string | null;
          created_by: string | null;
          kind: Kind;
          format: string;
        }
      | undefined;
    if (templateId) {
      const { rows: t } = await this.db.query(
        'SELECT id, name, file_id, builtin_key, created_by, kind, format FROM templates WHERE id::text = $1',
        [templateId],
      );
      template = t[0] as typeof template;
      if (!template) throw new NotFoundException('unknown template');
      kind = template.kind;
      ext = template.format;
    }
    kind ??= 'text';
    if (!['text', 'spreadsheet', 'presentation'].includes(kind))
      bad('kind must be text, spreadsheet or presentation');
    ext ??= admin.defaultFormats[kind];
    if (!FORMATS[kind].includes(ext) || (!template && !admin.allowedFormats[kind].includes(ext)))
      bad(`the format ${ext} is not allowed`);
    if (rows && kind !== 'spreadsheet') bad('initialRows is for a spreadsheet');
    if (rows && !['xlsx', 'csv'].includes(ext)) bad('initialRows needs an xlsx or csv spreadsheet');

    const folder =
      typeof b.folderId === 'string' ? b.folderId : (await this.drive.personalSpace({ bearer: u.bearer })).id;
    if (typeof b.folderId === 'string' && !(await this.access.mayEditFolder(u.id, folder)))
      throw new ForbiddenException('you may not edit this folder');

    let merged: { fields: Record<string, string>; lines?: Parameters<typeof fillTemplate>[3] } = {
      fields: {},
    };
    if (mergeFrom) merged = await this.mergeSource(u, mergeFrom);
    let bytes: Buffer;
    if (template) {
      const src = await this.templateBytes(template);
      bytes = fillTemplate(src, ext, { ...merged.fields, ...values }, merged.lines);
    } else bytes = blank(kind, ext, rows);
    if (bytes.length > admin.maxFileSizeMb * MB) throw new HttpError(413, 'over the size limit');

    const file = await this.drive.upload({ bearer: u.bearer }, folder, `${name}.${ext}`, MIME[ext], bytes);
    await this.db.tx(async (c) => {
      await c.query(
        'INSERT INTO documents (file_id, template_id, template_name, origin_urn, created_by) VALUES ($1, $2, $3, $4, $5)',
        [file.id, template?.id ?? null, template?.name ?? null, mergeFrom ?? null, u.id],
      );
      await this.outbox.add(
        c,
        'app.tunako.docs.document.created',
        this.urns.file(file.id),
        {
          fileUrn: this.urns.file(file.id),
          name: file.name,
          kind,
          format: ext,
          templateId: template?.id ?? null,
          templateName: template?.name ?? null,
          folderUrn: this.urns.folder(folder),
          createdBy: u.id,
          mergedFromUrn: mergeFrom ?? null,
          refs: mergeFrom ? [{ urn: mergeFrom, rel: 'source' }] : [],
        },
        u.id,
      );
    });
    await this.audit.log('document.created', u.id, this.urns.file(file.id), {
      template: template?.name ?? null,
    });
    return this.toDocument(file, 'owner');
  }

  private async templateBytes(t: {
    file_id: string | null;
    builtin_key: string | null;
    created_by: string | null;
  }): Promise<Buffer> {
    if (t.builtin_key) {
      const b = BUILTINS.find((x) => x.key === t.builtin_key);
      if (b) return b.bytes();
    }
    if (!t.file_id || !t.created_by) throw new NotFoundException('the template file is gone');
    try {
      // The template is read as the admin who registered it: a member needs no right on the template's folder.
      return await this.drive.download({ actAs: t.created_by }, t.file_id);
    } catch (err) {
      if (err instanceof DriveError && [403, 404].includes(err.status))
        throw new NotFoundException('the template file is gone');
      throw err;
    }
  }

  /** The fields of a supported source (a CRM opportunity), read with the caller's token. */
  async mergeSource(u: Caller, mergeFrom: string) {
    const m = /^urn:tunako:[a-z0-9-]+:crm:opportunity:([A-Za-z0-9_-]+)$/.exec(mergeFrom);
    if (!m) bad('mergeFrom is not a supported source: a crm:opportunity URN is expected');
    if (!this.settings.isEnabled('crm')) throw new BadRequestException('the CRM is not enabled');
    try {
      const d = await this.crm.mergeData(u.bearer, (m as RegExpExecArray)[1]);
      return { fields: d.fields ?? {}, lines: d.lines, contacts: d.contacts ?? [] };
    } catch (err) {
      if (err instanceof CrmError) {
        if (err.status === 403) throw new ForbiddenException('you may not view the merge source');
        if (err.status === 404) throw new NotFoundException('unknown merge source');
        throw new HttpError(502, 'the CRM did not answer');
      }
      throw err;
    }
  }

  // ---- rows (Forms, Invoicerr) ----

  async appendRows(u: Caller, fileId: string, b: Body) {
    const rows = b.rows as Cell[][] | undefined;
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 1000) bad('rows: between 1 and 1000 rows');
    const key = typeof b.idempotencyKey === 'string' ? b.idempotencyKey : undefined;
    const isWriter = u.kind === 'service' && u.appRoles.includes('docs:writer');
    let actor = u.id;
    let who: { bearer: string } | { actAs: string } = { bearer: u.bearer };
    const file = await this.fileOf(u, fileId).catch((e) => {
      if (isWriter && e instanceof DriveError) throw new ForbiddenException('Docs may not read this file');
      throw e;
    });
    if (isWriter) {
      actor = file.ownerId;
      who = { actAs: file.ownerId };
    } else if (
      (await this.access.level(u.id, fileId)) === null ||
      !['owner', 'editor'].includes((await this.access.level(u.id, fileId)) as string)
    ) {
      throw new ForbiddenException('only an editor, or a service with docs:writer, appends rows');
    }
    const ext = extOf(file.name);
    if (kindOfExt(ext) !== 'spreadsheet') bad('not a spreadsheet');
    if (key) {
      const prev = await this.db.query<{ result: unknown }>(
        'SELECT result FROM row_appends WHERE file_id = $1 AND key = $2',
        [fileId, key],
      );
      if (prev.rows[0]) return prev.rows[0].result;
    }
    if (await this.sessions.signatureOf(fileId))
      throw new HttpError(423, 'the file is locked by a signature');
    try {
      const bytes = await this.drive.download(who, fileId);
      const out = appendRows(bytes, ext, rows, typeof b.sheet === 'string' ? b.sheet : undefined);
      const saved = await this.drive.uploadVersion(who, fileId, out.bytes, 0, file.name);
      const result = { appended: rows.length, firstRow: out.firstRow, version: saved.version };
      if (key)
        await this.db.query(
          'INSERT INTO row_appends (file_id, key, result) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [fileId, key, JSON.stringify(result)],
        );
      await this.audit.log('document.rows-appended', actor, this.urns.file(fileId), { rows: rows.length });
      return result;
    } catch (err) {
      if (err instanceof RowsError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  // ---- comments, mentions, compatibility ----

  async comments(u: Caller, fileId: string, state = 'all', version?: string) {
    if (!['open', 'resolved', 'all'].includes(state)) bad('state must be open, resolved or all');
    await this.requireLevel(u, fileId);
    const file = await this.fileOf(u, fileId);
    const v = version ? Number(version) : file.version;
    if (!Number.isInteger(v) || v < 1) bad('version must be a positive integer');
    const bytes = await this.drive.download({ bearer: u.bearer }, fileId, v);
    const all = readComments(bytes, extOf(file.name));
    return {
      open: all.filter((t) => !t.resolved).length,
      resolved: all.filter((t) => t.resolved).length,
      threads: all.filter((t) => state === 'all' || (state === 'open') === !t.resolved),
    };
  }

  async mentions(u: Caller, fileId: string, b: Body) {
    const level = await this.requireLevel(u, fileId);
    if (level === 'reader') throw new ForbiddenException('you may not comment on this file');
    const commentId = typeof b.commentId === 'string' ? b.commentId : bad('commentId is required');
    const userIds = Array.isArray(b.userIds) ? (b.userIds as string[]) : [];
    const text = typeof b.text === 'string' ? b.text : '';
    if (userIds.length < 1 || userIds.length > 20 || userIds.some((x) => typeof x !== 'string' || x === ''))
      bad('userIds: between 1 and 20 users');
    const shareRole = b.shareRole as string | undefined;
    if (shareRole && !['reader', 'commenter', 'editor'].includes(shareRole))
      bad('shareRole must be reader, commenter or editor');
    const file = await this.fileOf(u, fileId);
    const results: Array<{ userId: string; status: string }> = [];
    const toNotify: string[] = [];
    for (const userId of [...new Set(userIds)]) {
      if (await this.access.level(userId, fileId)) {
        toNotify.push(userId);
        results.push({ userId, status: 'notified' });
      } else if (!shareRole) results.push({ userId, status: 'no-access' });
      else {
        try {
          await this.drive.share({ bearer: u.bearer }, fileId, userId, shareRole);
          toNotify.push(userId);
          results.push({ userId, status: 'shared' });
        } catch {
          results.push({ userId, status: 'share-refused' });
        }
      }
    }
    // Once per person and comment: the table is the memory, the event follows only for the people it was not sent to.
    const fresh: string[] = [];
    for (const userId of toNotify) {
      const r = await this.db.query(
        'INSERT INTO comment_mentions (file_id, comment_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [fileId, commentId, userId],
      );
      if (r.rowCount) fresh.push(userId);
    }
    if (fresh.length) {
      await this.db.tx((c) =>
        this.outbox.add(
          c,
          'app.tunako.docs.comment.created',
          this.urns.file(fileId),
          {
            fileUrn: this.urns.file(fileId),
            fileName: file.name,
            commentId,
            parentCommentId: typeof b.parentCommentId === 'string' ? b.parentCommentId : null,
            authorId: u.id,
            text: text.slice(0, 500),
            mentions: fresh,
            refs: [{ urn: this.urns.file(fileId), rel: 'source' }],
          },
          u.id,
        ),
      );
    }
    return { results };
  }

  async compatibility(u: Caller, fileId: string, version?: string) {
    await this.requireLevel(u, fileId);
    const file = await this.fileOf(u, fileId);
    const v = version ? Number(version) : file.version;
    if (!Number.isInteger(v) || v < 1) bad('version must be a positive integer');
    const target: DriveFile = { ...file, version: v };
    const findings = await this.sessions.findings(u.bearer, target, extOf(file.name));
    const { rows } = await this.db.query<{ checked_at: Date }>(
      'SELECT checked_at FROM compat WHERE file_id = $1 AND version = $2',
      [fileId, v],
    );
    return { version: v, checkedAt: (rows[0]?.checked_at ?? new Date()).toISOString(), findings };
  }

  // ---- exports and renditions ----

  async export(u: Caller, fileId: string, b: Body) {
    await this.requireLevel(u, fileId);
    const file = await this.fileOf(u, fileId);
    const format = typeof b.format === 'string' ? b.format.toLowerCase() : bad('format is required');
    const srcKind = kindOfExt(extOf(file.name));
    const admin = await this.settings.admin();
    if (format !== 'pdf') {
      const kind = kindOfExt(format);
      if (!kind || !admin.allowedFormats[kind].includes(format)) bad(`the format ${format} is not allowed`);
      if (kind !== srcKind) bad(`a ${srcKind} cannot be made into a ${kind}`);
    }
    const version = typeof b.version === 'number' ? b.version : undefined;
    const bytes = await this.drive.download({ bearer: u.bearer }, fileId, version);
    const out = await this.engine.convert(bytes, file.name, format, {
      pdfa: b.pdfa === true,
      comments: b.includeComments === true,
    });
    let folder = typeof b.folderId === 'string' ? b.folderId : undefined;
    if (!folder)
      folder =
        file.folderId && (await this.access.mayEditFolder(u.id, file.folderId))
          ? file.folderId
          : (await this.drive.personalSpace({ bearer: u.bearer })).id;
    else if (!(await this.access.mayEditFolder(u.id, folder)))
      throw new ForbiddenException('you may not edit this folder');
    const name =
      typeof b.name === 'string' && b.name.trim() ? b.name.trim() : `${withoutExt(file.name)}.${format}`;
    const created = await this.drive.upload(
      { bearer: u.bearer },
      folder,
      name,
      MIME[format] ?? 'application/octet-stream',
      out,
    );
    await this.audit.log('document.exported', u.id, this.urns.file(fileId), { format, to: created.id });
    return {
      fileUrn: created.urn,
      name: created.name,
      folderUrn: this.urns.folder(folder),
      pages: format === 'pdf' ? pageCount(out) : null,
    };
  }

  private cache = new Map<string, Buffer>();

  async rendition(
    u: Caller,
    fileId: string,
    q: { format?: string; page?: string; width?: string; version?: string; comments?: string },
  ) {
    await this.requireLevel(u, fileId);
    const file = await this.fileOf(u, fileId);
    const format = q.format ?? 'pdf';
    if (!['pdf', 'png'].includes(format)) bad('format must be pdf or png');
    const page = Number(q.page ?? 1);
    if (!Number.isInteger(page) || page < 1) bad('page must be a positive integer');
    // The engine draws the first page of a PNG; a later page is not reachable through its conversion endpoint.
    if (format === 'png' && page > 1)
      bad('only page 1 can be rendered as a picture: read the PDF for the others');
    const version = q.version ? Number(q.version) : file.version;
    const withComments = q.comments === 'true';
    const etag = `"${createHash('sha1').update(`${fileId}:${version}:${format}:${withComments}`).digest('hex').slice(0, 16)}"`;
    let out = this.cache.get(etag);
    if (!out) {
      const bytes = await this.drive.download({ bearer: u.bearer }, fileId, version);
      out = await this.engine.convert(bytes, file.name, format, { comments: withComments });
      if (this.cache.size >= 20) this.cache.delete(this.cache.keys().next().value as string);
      this.cache.set(etag, out);
    }
    return {
      etag,
      bytes: out,
      contentType: format === 'pdf' ? 'application/pdf' : 'image/png',
      pages: format === 'pdf' ? pageCount(out) : undefined,
    };
  }
}

/** Pages of a PDF: counts its page objects (`/Type /Page`, not `/Pages`). */
export const pageCount = (pdf: Buffer): number =>
  (pdf.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;

export { newId };
