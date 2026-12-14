import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { Db } from '@tunako/nest';

export class InvoicerrError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface InvoicerrConn {
  baseUrl: string;
  key: string;
}

export interface DraftLine {
  description: string;
  quantity: number;
  unitPrice: number;
  taxRatePercent?: number | null;
}

/** Encrypts the API key at rest (AES-256-GCM) with a key from the environment; never written in clear, never returned. */
export function encryptSecret(plain: string): string {
  const raw = process.env.DOCS_SECRET_KEY;
  if (!raw)
    throw new UnprocessableEntityException({
      error: 'no-secret-key',
      message: 'DOCS_SECRET_KEY is not set: a key cannot be stored',
    });
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', createHash('sha256').update(raw).digest(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
}

export function decryptSecret(stored: string): string | null {
  const raw = process.env.DOCS_SECRET_KEY;
  if (!raw) return null;
  try {
    const [iv, tag, body] = stored.split('.').map((p) => Buffer.from(p, 'base64'));
    const d = createDecipheriv('aes-256-gcm', createHash('sha256').update(raw).digest(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * The outbound connector to Invoicerr (outside the suite), written against its real REST routes: the API key in
 * `x-api-key`, `GET|POST /api/clients`, and `POST /api/documents/types/invoice/actions/save-draft` for a draft.
 * Docs asks for a draft and nothing else: it never sends an invoice and knows no price list.
 */
@Injectable()
export class InvoicerrClient {
  private readonly log = new Logger('Invoicerr');

  constructor(private readonly db: Db) {}

  async conn(): Promise<InvoicerrConn | null> {
    const { rows } = await this.db.query<{ enabled: boolean; base_url: string; secret_enc: string | null }>(
      "SELECT enabled, base_url, secret_enc FROM connectors WHERE name = 'invoicerr'",
    );
    const c = rows[0];
    const key = c?.secret_enc ? decryptSecret(c.secret_enc) : null;
    return c?.enabled && key ? { baseUrl: c.base_url.replace(/\/$/, ''), key } : null;
  }

  private async req<T>(conn: InvoicerrConn, method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${conn.baseUrl}/api${path}`, {
        method,
        headers: {
          'x-api-key': conn.key,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      this.log.warn(`Invoicerr is not reachable: ${(err as Error).message}`);
      throw new InvoicerrError(503, 'Invoicerr is not reachable');
    }
    if (!res.ok)
      throw new InvoicerrError(res.status, `Invoicerr answered ${res.status} on ${method} ${path}`);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  /** A cheap authenticated read: the key is accepted and Invoicerr answers. */
  async test(conn: InvoicerrConn): Promise<void> {
    await this.req(conn, 'GET', '/clients?page=1');
  }

  /** The customer of that name, made when Invoicerr has none (page by page: Invoicerr pages by ten). */
  async customerId(
    conn: InvoicerrConn,
    c: { name: string; address?: string; email?: string; siren?: string; vatNumber?: string },
  ): Promise<string> {
    for (let page = 1; page <= 50; page++) {
      const r = await this.req<{ pageCount: number; clients: Array<{ id: string; name: string }> }>(
        conn,
        'GET',
        `/clients?page=${page}`,
      );
      const found = r.clients.find((x) => x.name.trim().toLowerCase() === c.name.trim().toLowerCase());
      if (found) return found.id;
      if (page >= r.pageCount) break;
    }
    const made = await this.req<{ id: string }>(conn, 'POST', '/clients', {
      name: c.name,
      country: 'FR',
      countryCode: 'FR',
      currency: 'EUR',
      isActive: true,
      type: 'COMPANY',
      address: c.address ?? null,
      contactEmail: c.email ?? undefined,
      identifiers: [
        ...(c.siren ? [{ scheme: 'LEGAL_ID', value: c.siren }] : []),
        ...(c.vatNumber ? [{ scheme: 'VAT', value: c.vatNumber }] : []),
      ],
    });
    return made.id;
  }

  async saveDraft(
    conn: InvoicerrConn,
    clientId: string,
    lines: DraftLine[],
    originUrl: string,
  ): Promise<{ id: string; reference: string; url: string }> {
    const r = await this.req<{
      document?: { id: string; displayNumber?: string | null; number?: string | null };
    }>(conn, 'POST', '/documents/types/invoice/actions/save-draft', {
      data: {
        client: clientId,
        currency: 'EUR',
        notes: `Créé depuis Tunako Docs : ${originUrl}`,
        lines: lines.map((l) => ({
          description: l.description,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          vatRate: l.taxRatePercent ?? undefined,
        })),
      },
    });
    const doc = r?.document;
    if (!doc) throw new InvoicerrError(502, 'Invoicerr did not return the draft');
    return {
      id: doc.id,
      reference: doc.displayNumber ?? doc.number ?? doc.id,
      url: `${conn.baseUrl}/invoices/${doc.id}`,
    };
  }
}
