import { ForbiddenException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Access } from './access';
import { Audit } from './audit';
import { CrmClient } from './clients/crm';
import { type DraftLine, InvoicerrClient, InvoicerrError } from './clients/invoicerr';
import { type Caller, DocumentsService } from './documents.service';
import { Drive } from './drive';
import { extOf } from './formats';
import { readZip, text, xmlUnescape } from './office/zip';
import { HttpError } from './sessions';
import { Urns } from './urns';
import type { Body } from './util';

const PLAIN = (xml: string) => xmlUnescape(xml.replace(/<\/w:p>/g, ' ').replace(/<[^>]+>/g, '')).trim();
const num = (s: string) =>
  s.trim() === '' ? Number.NaN : Number(s.replace(/[\s€%\u00a0]/g, '').replace(',', '.'));

/**
 * The lines of the first Word table whose columns are description, quantity, unit price, amount excluding tax: a
 * best effort (DOC-036). Returns nothing when the document has no such table.
 */
export function linesOfDocx(bytes: Buffer): DraftLine[] {
  const xml = text(readZip(bytes), 'word/document.xml') ?? '';
  for (const t of xml.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>/g)) {
    const rows = [...t[1].matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)].map((r) =>
      [...r[0].matchAll(/<w:tc>([\s\S]*?)<\/w:tc>/g)].map((c) => PLAIN(c[1])),
    );
    const head = (rows[0] ?? []).map((h) => h.toLowerCase());
    const col = (re: RegExp) => head.findIndex((h) => re.test(h));
    const d = col(/descr|désignation|designation|libell/);
    const q = col(/quant|qté|qte|qty/);
    const p = col(/unit|prix|\bpu\b/);
    if (d < 0 || q < 0 || p < 0) continue;
    const lines = rows
      .slice(1)
      .map((r) => ({ description: r[d] ?? '', quantity: num(r[q] ?? ''), unitPrice: num(r[p] ?? '') }))
      .filter((l) => l.description && Number.isFinite(l.quantity) && Number.isFinite(l.unitPrice));
    if (lines.length) return lines;
  }
  return [];
}

@Injectable()
export class Invoices {
  constructor(
    private readonly docs: DocumentsService,
    private readonly access: Access,
    private readonly invoicerr: InvoicerrClient,
    private readonly crm: CrmClient,
    private readonly audit: Audit,
    private readonly urns: Urns,
    private readonly drive: Drive,
  ) {}

  async draft(u: Caller, fileId: string, b: Body) {
    if (!(await this.access.level(u.id, fileId))) throw new ForbiddenException('you may not view this file');
    const conn = await this.invoicerr.conn();
    if (!conn)
      throw new UnprocessableEntityException({
        error: 'no-connector',
        message: 'Invoicerr is not connected',
      });
    const file = await this.docs.fileOf(u, fileId);
    let lines = Array.isArray(b.lines) ? (b.lines as DraftLine[]) : [];
    if (!lines.length && extOf(file.name) === 'docx')
      lines = linesOfDocx(await this.drive.download({ bearer: u.bearer }, fileId));
    if (!lines.length)
      throw new UnprocessableEntityException({
        error: 'no-lines',
        message: 'no lines were given and the document has no table of lines',
      });

    let customer = b.customer as
      | { name: string; address?: string; email?: string; siren?: string; vatNumber?: string }
      | undefined;
    if (!customer) {
      const origin = (await this.docs.signatureOrigin(fileId)) ?? null;
      const m = origin && /:crm:opportunity:([A-Za-z0-9_-]+)$/.exec(origin);
      if (m) {
        const f = (await this.crm.mergeData(u.bearer, m[1]).catch(() => null))?.fields ?? {};
        if (f['account.name'])
          customer = { name: f['account.name'], address: f['account.address'], siren: f['account.siren'] };
      }
    }
    if (!customer?.name)
      throw new UnprocessableEntityException({
        error: 'no-customer',
        message: 'no customer was given and the document has no CRM account',
      });
    try {
      const id = await this.invoicerr.customerId(conn, customer);
      const draft = await this.invoicerr.saveDraft(conn, id, lines, this.urns.link(fileId));
      await this.audit.log('invoice.draft-created', u.id, this.urns.file(fileId), {
        reference: draft.reference,
      });
      return { reference: draft.reference, url: draft.url, lines, customerName: customer.name };
    } catch (err) {
      if (err instanceof InvoicerrError) throw new HttpError(502, `Invoicerr answered ${err.status}`);
      throw err;
    }
  }
}
