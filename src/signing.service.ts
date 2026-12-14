import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { Audit } from './audit';
import { CrmClient, CrmError } from './clients/crm';
import { SignClient, SignError, type SignerInput } from './clients/sign';
import { type Caller, DocumentsService } from './documents.service';
import { Drive } from './drive';
import { Engine } from './engine';
import { extOf, kindOfExt, MIME, withoutExt } from './formats';
import { HttpError } from './sessions';
import { Settings } from './settings';
import { Urns } from './urns';
import type { Body } from './util';

export interface Proposed {
  userId?: string | null;
  name: string;
  email?: string | null;
  sourceUrn?: string | null;
  title?: string | null;
  role: 'signer' | 'reviewer' | 'copy';
  internal: boolean;
  origin: 'crm' | 'you' | 'template';
}

/** "Envoyer pour signature": freeze a PDF copy in Drive and open a draft in Sign. Nothing is sent from here. */
@Injectable()
export class Signing {
  constructor(
    private readonly db: Db,
    private readonly docs: DocumentsService,
    private readonly access: Access,
    private readonly drive: Drive,
    private readonly engine: Engine,
    private readonly sign: SignClient,
    private readonly crm: CrmClient,
    private readonly settings: Settings,
    private readonly audit: Audit,
    private readonly urns: Urns,
  ) {}

  private pdfName = (name: string) => `${withoutExt(name)}, pour signature.pdf`;

  private async origin(fileId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ origin_urn: string | null }>(
      'SELECT origin_urn FROM documents WHERE file_id = $1',
      [fileId],
    );
    return rows[0]?.origin_urn ?? null;
  }

  /** The proposal: the caller, the CRM opportunity's contacts. Only a proposal: the person edits it in Sign. */
  private async proposal(u: Caller, originUrn: string | null): Promise<Proposed[]> {
    const out: Proposed[] = [
      {
        userId: u.id,
        name: u.name,
        email: null,
        sourceUrn: null,
        role: 'signer',
        internal: true,
        origin: 'you',
      },
    ];
    const m = originUrn && /:crm:opportunity:([A-Za-z0-9_-]+)$/.exec(originUrn);
    if (m && this.settings.isEnabled('crm')) {
      try {
        const data = await this.crm.mergeData(u.bearer, m[1]);
        for (const c of data.contacts ?? []) {
          out.unshift({
            userId: null,
            name: c.name,
            email: c.email ?? null,
            sourceUrn: c.contactUrn ?? null,
            title: c.jobTitle ?? null,
            role: 'signer',
            internal: false,
            origin: 'crm',
          });
        }
      } catch (err) {
        if (!(err instanceof CrmError)) throw err; // a CRM that does not answer leaves the proposal shorter
      }
    }
    return out;
  }

  async preview(u: Caller, fileId: string) {
    await this.docs.requireLevel(u, fileId);
    const file = await this.docs.fileOf(u, fileId);
    const pending = await this.db.query<{ request_urn: string; status: string }>(
      "SELECT request_urn, status FROM signatures WHERE file_id = $1 AND status IN ('pending', 'signed') LIMIT 1",
      [fileId],
    );
    if (pending.rows[0])
      throw new ConflictException({
        statusCode: 409,
        error: 'signature-in-progress',
        requestUrn: pending.rows[0].request_urn,
        message: 'a signature request on this document is already in progress',
      });
    const available = this.settings.isEnabled('sign');
    const originUrn = available ? await this.origin(fileId) : null;
    const folder = file.folderId
      ? await this.drive.folder({ bearer: u.bearer }, file.folderId).catch(() => null)
      : null;
    return {
      pdfName: this.pdfName(file.name),
      folder: {
        id: folder?.id ?? file.folderId ?? '',
        name: folder?.name ?? '',
        ...(folder?.path ? { path: folder.path } : {}),
      },
      pages: null,
      originUrn,
      proposedSigners: available ? await this.proposal(u, originUrn) : [],
    };
  }

  async send(u: Caller, fileId: string, b: Body) {
    const level = await this.docs.requireLevel(u, fileId);
    if (level !== 'owner' && level !== 'editor')
      throw new ForbiddenException('only an editor sends a document for signature');
    if (!this.settings.isEnabled('sign'))
      throw new UnprocessableEntityException({ error: 'sign-disabled', message: 'Sign is not enabled' });
    const file = await this.docs.fileOf(u, fileId);
    if (kindOfExt(extOf(file.name)) === null) throw new HttpError(415, 'Docs does not open this format');
    const taken = await this.db.query<{ request_urn: string }>(
      "SELECT request_urn FROM signatures WHERE file_id = $1 AND status IN ('pending', 'signed') LIMIT 1",
      [fileId],
    );
    if (taken.rows[0])
      throw new ConflictException({
        statusCode: 409,
        error: 'signature-in-progress',
        requestUrn: taken.rows[0].request_urn,
        message: 'a request on this document is in progress or it is already signed',
      });

    const key = `docs-${fileId}-${file.version}`;
    // A double click finds the PDF already frozen for this version: one copy in Drive, one draft in Sign.
    const prev = await this.db.query<{ pdf_file_urn: string }>(
      "SELECT pdf_file_urn FROM signatures WHERE file_id = $1 AND version = $2 AND status = 'draft' LIMIT 1",
      [fileId, file.version],
    );
    let pdfUrn = prev.rows[0]?.pdf_file_urn;
    if (!pdfUrn) {
      const bytes = await this.drive.download({ bearer: u.bearer }, fileId, file.version);
      const pdf = await this.engine.convert(bytes, file.name, 'pdf');
      const folder =
        file.folderId && (await this.access.mayEditFolder(u.id, file.folderId))
          ? file.folderId
          : (await this.drive.personalSpace({ bearer: u.bearer })).id;
      const created = await this.drive.upload(
        { bearer: u.bearer },
        folder,
        this.pdfName(file.name),
        MIME.pdf,
        pdf,
      );
      pdfUrn = created.urn;
    }
    const originUrn = await this.origin(fileId);
    const signers = Array.isArray(b.signers)
      ? (b.signers as SignerInput[]).map((s, i) => ({ ...s, step: s.step ?? i + 1 }))
      : ((await this.proposal(u, originUrn)).map((p, i) => ({
          ...(p.userId ? { userId: p.userId } : { name: p.name, email: p.email ?? undefined }),
          ...(p.sourceUrn ? { sourceUrn: p.sourceUrn } : {}),
          role: p.role,
          step: i + 1,
        })) as SignerInput[]);
    let draft: Awaited<ReturnType<SignClient['createDraft']>>;
    try {
      draft = await this.sign.createDraft(u.bearer, {
        fileUrn: pdfUrn,
        title: withoutExt(file.name),
        sourceFileUrn: this.urns.file(fileId),
        ...(originUrn ? { originUrn } : {}),
        signers,
        idempotencyKey: key,
      });
    } catch (err) {
      if (err instanceof SignError && err.status === 403)
        throw new ForbiddenException('you are not a sender in Sign');
      if (err instanceof SignError && [409, 423].includes(err.status))
        throw new ConflictException('Sign refuses this document: a request is in progress or it is signed');
      throw err;
    }
    await this.db.query(
      `INSERT INTO signatures (request_urn, file_id, version, pdf_file_urn, status) VALUES ($1, $2, $3, $4, 'draft')
       ON CONFLICT (request_urn) DO NOTHING`,
      [draft.urn, fileId, file.version, pdfUrn],
    );
    await this.audit.log('signature.requested', u.id, this.urns.file(fileId), { requestUrn: draft.urn });
    return {
      requestUrn: draft.urn,
      requestId: draft.id,
      pdfFileUrn: pdfUrn,
      signUrl: this.sign.signUrl(draft.id),
    };
  }

  // ---- what Sign tells us (consumers) ----

  /** `sent`: the source is locked. Docs may not have seen the draft (made elsewhere): then the row is created here. */
  async markPending(requestUrn: string, sourceFileUrn: string | null) {
    if (!sourceFileUrn) return;
    await this.db.query(
      `INSERT INTO signatures (request_urn, file_id, status) VALUES ($1, $2, 'pending')
       ON CONFLICT (request_urn) DO UPDATE SET status = 'pending', updated_at = now()`,
      [requestUrn, this.urns.idOf(sourceFileUrn)],
    );
  }

  async markSigned(
    requestUrn: string,
    sourceFileUrn: string | null,
    signedFileUrn: string,
    at: string,
    signers: string[],
  ) {
    if (!sourceFileUrn) return;
    await this.db.query(
      `INSERT INTO signatures (request_urn, file_id, status, signed_file_urn, signed_at, signed_by) VALUES ($1, $2, 'signed', $3, $4, $5)
       ON CONFLICT (request_urn) DO UPDATE SET status = 'signed', signed_file_urn = $3, signed_at = $4, signed_by = $5, updated_at = now()`,
      [requestUrn, this.urns.idOf(sourceFileUrn), signedFileUrn, at, JSON.stringify(signers)],
    );
  }

  /** Refused, cancelled or expired: the document can be edited again. */
  async markClosed(requestUrn: string) {
    await this.db.query(
      "UPDATE signatures SET status = 'closed', updated_at = now() WHERE request_urn = $1",
      [requestUrn],
    );
  }
}
