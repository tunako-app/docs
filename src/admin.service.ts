import { ForbiddenException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { Audit } from './audit';
import { encryptSecret, InvoicerrClient, InvoicerrError } from './clients/invoicerr';
import type { Caller } from './documents.service';
import { Drive, DriveError } from './drive';
import { Engine, EngineError } from './engine';
import { extOf, FORMATS } from './formats';
import { type AdminSettings, type EngineSettings, Settings } from './settings';
import { TemplatesService } from './templates.service';
import { Urns } from './urns';
import { asBody, bad, cursorOf, newId, offsetOf, str } from './util';

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal)$/;

/** https everywhere, http only for the machine itself (development). */
function checkUrl(v: unknown, what: string): string {
  if (typeof v !== 'string') return bad(`${what} is required`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return bad(`${what} is not an address`);
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL.test(u.hostname)))
    return bad(`${what} must be https (http only for localhost)`);
  return v.replace(/\/$/, '');
}

@Injectable()
export class AdminService {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly settings: Settings,
    private readonly engine: Engine,
    private readonly audit: Audit,
    private readonly drive: Drive,
    private readonly templates: TemplatesService,
    private readonly invoicerr: InvoicerrClient,
    private readonly urns: Urns,
  ) {}

  // ---- settings ----

  async getSettings(u: Caller) {
    await this.access.requireAdmin(u.id);
    return this.settings.admin();
  }

  async putSettings(u: Caller, raw: unknown) {
    await this.access.requireAdmin(u.id);
    const b = asBody(raw);
    const cur = await this.settings.admin();
    const allowed = {
      ...cur.allowedFormats,
      ...((b.allowedFormats ?? {}) as Partial<AdminSettings['allowedFormats']>),
    };
    for (const kind of Object.keys(FORMATS) as Array<keyof typeof FORMATS>) {
      if (
        !Array.isArray(allowed[kind]) ||
        allowed[kind].length < 1 ||
        allowed[kind].some((f) => !FORMATS[kind].includes(f))
      )
        bad(`allowedFormats.${kind}: at least one of ${FORMATS[kind].join(', ')}`);
    }
    const defaults = {
      ...cur.defaultFormats,
      ...((b.defaultFormats ?? {}) as Partial<AdminSettings['defaultFormats']>),
    };
    for (const kind of Object.keys(FORMATS) as Array<keyof typeof FORMATS>)
      if (!allowed[kind].includes(defaults[kind])) bad(`defaultFormats.${kind} is not an allowed format`);
    const next: AdminSettings = {
      ...cur,
      allowedFormats: allowed,
      defaultFormats: defaults,
      whoCreates: (b.whoCreates as AdminSettings['whoCreates']) ?? cur.whoCreates,
      maxFileSizeMb: (b.maxFileSizeMb as AdminSettings['maxFileSizeMb']) ?? cur.maxFileSizeMb,
      externalSharing: typeof b.externalSharing === 'boolean' ? b.externalSharing : cur.externalSharing,
      maxEditors: 'maxEditors' in b ? (b.maxEditors as number | null) : cur.maxEditors,
      hideBuiltinTemplates:
        typeof b.hideBuiltinTemplates === 'boolean' ? b.hideBuiltinTemplates : cur.hideBuiltinTemplates,
      saveCoalesceSeconds:
        typeof b.saveCoalesceSeconds === 'number' ? b.saveCoalesceSeconds : cur.saveCoalesceSeconds,
      macros: 'ignored',
    };
    if (!['everyone', 'managers', 'admins'].includes(next.whoCreates))
      bad('whoCreates must be everyone, managers or admins');
    if (![50, 100, 250, 500].includes(next.maxFileSizeMb)) bad('maxFileSizeMb must be 50, 100, 250 or 500');
    if (next.maxEditors !== null && (!Number.isInteger(next.maxEditors) || next.maxEditors < 1))
      bad('maxEditors is null (no limit) or at least 1');
    if (
      !Number.isInteger(next.saveCoalesceSeconds) ||
      next.saveCoalesceSeconds < 0 ||
      next.saveCoalesceSeconds > 3600
    )
      bad('saveCoalesceSeconds: 0 to 3600');
    await this.settings.saveAdmin(next);
    await this.audit.log('settings.changed', u.id, null, { keys: Object.keys(b) });
    return next;
  }

  /** The settings without the admin check: the number of editors shown to anyone in the frame (`/editors`). */
  getSettingsRaw = () => this.settings.admin();

  // ---- engine ----

  async getEngine(u: Caller) {
    await this.access.requireAdmin(u.id);
    return this.engineView(await this.settings.engine(), await this.engine.check());
  }

  private engineView(e: EngineSettings, h: Awaited<ReturnType<Engine['health']>>) {
    return {
      kind: e.kind,
      edition: 'community',
      version: h.version,
      publicUrl: e.publicUrl,
      internalUrl: e.internalUrl,
      wopiHostUrl: e.wopiHostUrl,
      adminSecretRef: e.adminSecretRef,
      status: h.status,
      wopi: {
        connected: this.engine.lastWopiAt !== null && Date.now() - this.engine.lastWopiAt < 86_400_000,
        tokenTtlSeconds: 3600,
      },
      openDocuments: h.openDocuments,
      openUsers: h.openUsers,
      memoryUsedBytes: h.memoryUsedBytes,
      memoryTotalBytes: h.memoryTotalBytes,
      checkedAt: h.checkedAt,
      // The community version may limit connections (to check before an unlimited deployment, decision 6).
      connectionLimitWarning: true,
    };
  }

  async putEngine(u: Caller, raw: unknown) {
    await this.access.requireAdmin(u.id);
    const b = asBody(raw);
    if (b.kind !== 'collabora') bad('kind must be collabora');
    const next: EngineSettings = {
      kind: 'collabora',
      publicUrl: checkUrl(b.publicUrl, 'publicUrl'),
      internalUrl: checkUrl(b.internalUrl, 'internalUrl'),
      wopiHostUrl: checkUrl(b.wopiHostUrl, 'wopiHostUrl'),
      adminSecretRef: typeof b.adminSecretRef === 'string' ? b.adminSecretRef : null,
    };
    if (next.adminSecretRef)
      throw new UnprocessableEntityException({
        error: 'vault-not-available',
        message: 'Vault is not available yet: set DOCS_ENGINE_ADMIN_PASSWORD in the environment',
      });
    try {
      await this.engine.discover(next, true);
    } catch (err) {
      if (err instanceof EngineError)
        throw new UnprocessableEntityException({
          error: 'engine-not-answering',
          message: 'the engine did not answer its discovery',
        });
      throw err;
    }
    await this.settings.saveEngine(next);
    this.engine.resetDiscovery();
    await this.audit.log('engine.changed', u.id, null, {
      publicUrl: next.publicUrl,
      internalUrl: next.internalUrl,
    });
    return this.engineView(next, await this.engine.check());
  }

  async testEngine(u: Caller) {
    await this.access.requireAdmin(u.id);
    const steps: Array<{ name: string; ok: boolean; latencyMs?: number; message?: string }> = [];
    const timed = async (name: string, fn: () => Promise<{ ok: boolean; message?: string } | undefined>) => {
      const t0 = Date.now();
      try {
        const r = (await fn()) ?? { ok: true };
        steps.push({
          name,
          ok: r.ok,
          latencyMs: Date.now() - t0,
          ...(r.message ? { message: r.message } : {}),
        });
      } catch (err) {
        steps.push({ name, ok: false, latencyMs: Date.now() - t0, message: (err as Error).message });
      }
    };
    await timed('discovery', async () => {
      await this.engine.discover(undefined, true);
      return undefined;
    });
    await timed('wopi-callback', () => this.engine.wopiCallback());
    await timed('conversion', async () => {
      const pdf = await this.engine.convert(Buffer.from('Tunako Docs'), 'test.txt', 'pdf');
      return { ok: pdf.subarray(0, 4).toString() === '%PDF' };
    });
    return { ok: steps.every((s) => s.ok), steps };
  }

  // ---- fonts ----

  async fonts(u: Caller) {
    await this.access.requireAdmin(u.id);
    const { rows } = await this.db.query<{
      id: string;
      name: string;
      family: string | null;
      file_urn: string;
      status: string;
    }>('SELECT * FROM fonts ORDER BY name');
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      family: r.family ?? undefined,
      fileUrn: r.file_urn,
      status: r.status,
    }));
  }

  async addFont(u: Caller, raw: unknown) {
    await this.access.requireAdmin(u.id);
    const urn = str(asBody(raw), 'fileUrn', true) as string;
    let file: Awaited<ReturnType<Drive['file']>>;
    try {
      file = await this.drive.file({ bearer: u.bearer }, this.urns.idOf(urn));
    } catch (err) {
      if (err instanceof DriveError && [403, 404].includes(err.status))
        throw new ForbiddenException('you may not read this file');
      throw err;
    }
    if (!['ttf', 'otf', 'woff2'].includes(extOf(file.name)))
      bad('a font is a TrueType, OpenType or WOFF2 file');
    const id = newId();
    const family = file.name.replace(/\.[^.]+$/, '');
    // The bytes stay in Drive; the engine receives a copy at load time, which is a deployment step (README).
    await this.db.query('INSERT INTO fonts (id, name, family, file_urn) VALUES ($1, $2, $3, $4)', [
      id,
      file.name,
      family,
      urn,
    ]);
    await this.audit.log('font.added', u.id, urn, { name: file.name });
    return { id, name: file.name, family, fileUrn: urn, status: 'pending' };
  }

  async removeFont(u: Caller, id: string) {
    await this.access.requireAdmin(u.id);
    await this.db.query('DELETE FROM fonts WHERE id::text = $1', [id]);
  }

  // ---- reports ----

  async compatibilityReport(
    u: Caller,
    q: { since?: string; result?: string; limit?: string; cursor?: string },
    csv: boolean,
  ) {
    await this.access.requireAdmin(u.id);
    if (q.result && !['clean', 'deviations', 'not-opened'].includes(q.result))
      bad('result must be clean, deviations or not-opened');
    const params: unknown[] = [];
    let where = '';
    if (q.since) {
      if (Number.isNaN(Date.parse(q.since))) bad('since must be a date-time');
      params.push(q.since);
      where = `WHERE checked_at >= $1`;
    }
    const { rows } = await this.db.query<{
      file_id: string;
      name: string;
      result: string;
      findings: unknown[];
      note: string | null;
    }>(
      `SELECT DISTINCT ON (file_id) file_id, name, result, findings, note FROM compat ${where} ORDER BY file_id, version DESC`,
      params,
    );
    const totals = { files: rows.length, clean: 0, deviations: 0, notOpened: 0 };
    for (const r of rows) {
      if (r.result === 'clean') totals.clean++;
      else if (r.result === 'deviations') totals.deviations++;
      else totals.notOpened++;
    }
    const filtered = rows.filter((r) => !q.result || r.result === q.result);
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50) || 50));
    const start = offsetOf(q.cursor);
    const items = filtered.slice(start, start + limit).map((r) => ({
      fileUrn: this.urns.file(r.file_id),
      name: r.name,
      result: r.result,
      findings: r.findings,
      commentsKept: null,
      historyKept: null,
      note: r.note,
    }));
    if (csv) {
      const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      return filtered
        .map((r) => [r.file_id, r.name, r.result, r.findings.length].map(esc).join(','))
        .join('\n');
    }
    return { totals, items, nextCursor: start + limit < filtered.length ? cursorOf(start + limit) : null };
  }

  async exportAll(u: Caller) {
    await this.access.requireAdmin(u.id);
    const gallery = await this.templates.gallery({});
    return {
      exportedAt: new Date().toISOString(),
      settings: await this.settings.admin(),
      categories: await this.templates.categories(),
      templates: gallery.items,
      fonts: await this.fonts(u),
    };
  }

  async auditLog(u: Caller, q: Record<string, string | undefined>) {
    await this.access.requireAdmin(u.id);
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (q.type) add('type = ?', q.type);
    if (q.actorId) add('actor_id = ?', q.actorId);
    if (q.fileUrn) add('subject = ?', q.fileUrn);
    if (q.from) add('at >= ?', q.from);
    if (q.to) add('at <= ?', q.to);
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50) || 50));
    const start = offsetOf(q.cursor);
    const { rows } = await this.db.query<{
      id: string;
      at: Date;
      type: string;
      actor_id: string;
      subject: string | null;
      detail: Record<string, unknown>;
    }>(
      `SELECT * FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, id LIMIT ${limit + 1} OFFSET ${start}`,
      params,
    );
    return {
      items: rows.slice(0, limit).map((r) => ({
        id: r.id,
        at: r.at.toISOString(),
        type: r.type,
        actorId: r.actor_id,
        subject: r.subject,
        detail: r.detail,
      })),
      nextCursor: rows.length > limit ? cursorOf(start + limit) : null,
    };
  }

  // ---- the Invoicerr connector ----

  private async connectorRow() {
    const { rows } = await this.db.query<{ enabled: boolean; base_url: string; secret_enc: string | null }>(
      "SELECT * FROM connectors WHERE name = 'invoicerr'",
    );
    return rows[0];
  }

  async getConnector(u: Caller) {
    await this.access.requireAdmin(u.id);
    const r = await this.connectorRow();
    return {
      enabled: r?.enabled ?? false,
      baseUrl: r?.base_url ?? '',
      secretRef: null,
      apiKeySet: !!r?.secret_enc,
    };
  }

  async putConnector(u: Caller, raw: unknown) {
    await this.access.requireAdmin(u.id);
    const b = asBody(raw);
    if (typeof b.enabled !== 'boolean') bad('enabled is required');
    const baseUrl = checkUrl(b.baseUrl, 'baseUrl');
    if (typeof b.secretRef === 'string')
      throw new UnprocessableEntityException({
        error: 'vault-not-available',
        message: 'Vault is not available yet: send the key as apiKey',
      });
    const prev = await this.connectorRow();
    const secret =
      typeof b.apiKey === 'string' && b.apiKey ? encryptSecret(b.apiKey) : (prev?.secret_enc ?? null);
    await this.db.query(
      `INSERT INTO connectors (name, enabled, base_url, secret_enc) VALUES ('invoicerr', $1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET enabled = $1, base_url = $2, secret_enc = $3`,
      [b.enabled, baseUrl, secret],
    );
    await this.audit.log('settings.changed', u.id, null, { connector: 'invoicerr', enabled: b.enabled });
    return { enabled: b.enabled, baseUrl, secretRef: null, apiKeySet: !!secret };
  }

  async testConnector(u: Caller) {
    await this.access.requireAdmin(u.id);
    const conn = await this.invoicerr.conn();
    if (!conn)
      throw new UnprocessableEntityException({ error: 'no-connector', message: 'no connector is set' });
    try {
      await this.invoicerr.test(conn);
      return { ok: true, status: 200 };
    } catch (err) {
      if (err instanceof InvoicerrError) return { ok: false, status: err.status, message: err.message };
      throw err;
    }
  }
}
