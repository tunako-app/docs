import { randomBytes } from 'node:crypto';
import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { type EngineSettings, Settings } from './settings';

export class EngineError extends ServiceUnavailableException {
  constructor(message = 'engine-unavailable') {
    super({ statusCode: 503, error: 'engine-unavailable', message });
  }
}

interface Discovery {
  at: number;
  /** extension to the engine's `edit` URL (as the engine writes it). */
  edit: Map<string, string>;
}

export interface EngineHealth {
  status: 'ok' | 'degraded' | 'down' | 'unknown';
  version: string | null;
  openDocuments: number | null;
  openUsers: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  checkedAt: string;
}

export interface ConvertOptions {
  /** PDF/A-2b instead of a plain PDF. */
  pdfa?: boolean;
  /** Keep the comments in the PDF. */
  comments?: boolean;
}

/**
 * The only place that knows the engine is Collabora Online: its discovery, its conversion endpoint, its
 * metrics. Everything else asks for "the editor URL of this file", "a PDF of these bytes" or "is it alive".
 * The WOPI paths of `wopi.controller.ts` are the other half of the seam.
 */
@Injectable()
export class Engine {
  private readonly log = new Logger('Engine');
  private discoveryCache: Discovery | null = null;
  private lastHealth: EngineHealth | null = null;
  /** Throwaway tokens for the engine test: token to expiry. */
  readonly testTokens = new Map<string, number>();
  /** When the engine last called the WOPI host with a real token (the admin screen's "connected"). */
  lastWopiAt: number | null = null;

  constructor(private readonly settings: Settings) {}

  private async fetchText(url: string, init?: RequestInit, ms = 8000): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
    } catch (err) {
      this.log.warn(`engine unreachable at ${url}: ${(err as Error).message}`);
      throw new EngineError();
    }
  }

  async discover(engine?: EngineSettings, force = false): Promise<Discovery> {
    if (!force && this.discoveryCache && Date.now() - this.discoveryCache.at < 300_000)
      return this.discoveryCache;
    const e = engine ?? (await this.settings.engine());
    const res = await this.fetchText(`${e.internalUrl.replace(/\/$/, '')}/hosting/discovery`);
    if (!res.ok) throw new EngineError(`the engine answered ${res.status} on its discovery`);
    const xml = await res.text();
    const edit = new Map<string, string>();
    for (const m of xml.matchAll(/<action\b[^>]*>/g)) {
      const ext = /\bext="([^"]+)"/.exec(m[0])?.[1];
      const name = /\bname="([^"]+)"/.exec(m[0])?.[1];
      const src = /\burlsrc="([^"]+)"/.exec(m[0])?.[1];
      if (ext && src && name === 'edit' && !edit.has(ext)) edit.set(ext, src.replace(/&amp;/g, '&'));
    }
    if (edit.size === 0) throw new EngineError('the engine does not know any format');
    this.discoveryCache = { at: Date.now(), edit };
    return this.discoveryCache;
  }

  resetDiscovery(): void {
    this.discoveryCache = null;
  }

  /** The URL the page posts its form to: the engine's frame address (the public one) and `WOPISrc`. */
  async editorUrl(ext: string, fileId: string, language?: string): Promise<string> {
    const e = await this.settings.engine();
    const src = (await this.discover(e)).edit.get(ext);
    if (!src) throw new EngineError(`the engine cannot open .${ext}`);
    // The engine writes its own address in the discovery; browsers reach it at the public one.
    const base = new URL(src);
    const pub = new URL(e.publicUrl);
    const path = `${pub.origin}${pub.pathname.replace(/\/$/, '')}${base.pathname}`;
    const wopiSrc = `${e.wopiHostUrl.replace(/\/$/, '')}/wopi/files/${encodeURIComponent(fileId)}`;
    const query = base.search ? `${base.search}&` : '?';
    const lang = language ? `&lang=${encodeURIComponent(language)}` : '';
    return `${path}${query}WOPISrc=${encodeURIComponent(wopiSrc)}${lang}`;
  }

  /** A document converted by the engine (`/cool/convert-to`): the bytes in, the bytes of the new format out. */
  async convert(bytes: Buffer, fileName: string, to: string, opts: ConvertOptions = {}): Promise<Buffer> {
    const e = await this.settings.engine();
    const form = new FormData();
    form.set('data', new Blob([new Uint8Array(bytes)]), fileName);
    const options: Record<string, unknown> = {};
    if (to === 'pdf' && opts.pdfa) options.SelectPdfVersion = { type: 'long', value: '2' };
    if (to === 'pdf' && opts.comments) options.ExportNotes = { type: 'boolean', value: 'true' };
    if (Object.keys(options).length) form.set('options', JSON.stringify(options));
    const res = await this.fetchText(
      `${e.internalUrl.replace(/\/$/, '')}/cool/convert-to/${to}`,
      { method: 'POST', body: form },
      120_000,
    );
    if (!res.ok) throw new EngineError(`the engine could not convert to ${to} (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  /** Prometheus text of the engine's admin console, when DOCS_ENGINE_ADMIN_PASSWORD (or the saved secret) is set. */
  private async metrics(e: EngineSettings): Promise<Record<string, number>> {
    const pass = process.env.DOCS_ENGINE_ADMIN_PASSWORD;
    if (!pass) return {};
    const user = process.env.DOCS_ENGINE_ADMIN_USER ?? 'admin';
    try {
      const res = await fetch(`${e.internalUrl.replace(/\/$/, '')}/cool/getMetrics`, {
        headers: { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return {};
      const out: Record<string, number> = {};
      for (const line of (await res.text()).split('\n')) {
        const m = /^([a-z_]+)\s+(\d+(?:\.\d+)?)$/.exec(line);
        if (m) out[m[1]] = Number(m[2]);
      }
      return out;
    } catch {
      return {};
    }
  }

  async check(): Promise<EngineHealth> {
    const e = await this.settings.engine();
    const base = e.internalUrl.replace(/\/$/, '');
    let health: EngineHealth;
    try {
      await this.discover(e, true);
      const caps = await fetch(`${base}/hosting/capabilities`, { signal: AbortSignal.timeout(5000) });
      const version = caps.ok
        ? (((await caps.json()) as { productVersion?: string }).productVersion ?? null)
        : null;
      const m = await this.metrics(e);
      health = {
        status: 'ok',
        version,
        openDocuments: m.document_active_count ?? null,
        openUsers: m.document_all_views_all_count ?? null,
        memoryUsedBytes: m.global_memory_used_bytes ?? null,
        memoryTotalBytes: m.global_host_system_memory_bytes ?? null,
        checkedAt: new Date().toISOString(),
      };
    } catch {
      health = {
        status: 'down',
        version: null,
        openDocuments: null,
        openUsers: null,
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        checkedAt: new Date().toISOString(),
      };
    }
    this.lastHealth = health;
    return health;
  }

  /** The last check, or a fresh one when none was made yet or it is older than a minute. */
  async health(): Promise<EngineHealth> {
    if (this.lastHealth && Date.now() - Date.parse(this.lastHealth.checkedAt) < 60_000)
      return this.lastHealth;
    return this.check();
  }

  /**
   * Makes the engine fetch `/wopi/files/__test` from Docs's WOPI address with a throwaway token (the engine's
   * own `wopiAccessCheck`): the way the admin finds out the address is not reachable from the engine.
   */
  async wopiCallback(): Promise<{ ok: boolean; message?: string }> {
    const e = await this.settings.engine();
    const token = randomBytes(16).toString('hex');
    this.testTokens.set(token, Date.now() + 60_000);
    const callbackUrl = `${e.wopiHostUrl.replace(/\/$/, '')}/wopi/files/__test?access_token=${token}`;
    try {
      const res = await this.fetchText(`${e.internalUrl.replace(/\/$/, '')}/hosting/wopiAccessCheck`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ callbackUrl }),
      });
      const body = (await res.json()) as { status?: string };
      return body.status === 'Ok'
        ? { ok: true }
        : { ok: false, message: `the engine says ${body.status ?? res.status}` };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    } finally {
      this.testTokens.delete(token);
    }
  }
}
