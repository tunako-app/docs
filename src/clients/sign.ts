import { Inject, Injectable } from '@nestjs/common';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

export class SignError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface SignerInput {
  userId?: string;
  name?: string;
  email?: string;
  sourceUrn?: string;
  role: 'signer' | 'reviewer' | 'copy';
  step: number;
}

export interface SignDraft {
  id: string;
  urn: string;
  status?: string;
}

/** Sign's REST API (`openapi/sign.yaml`), called with the sender's own token: Sign applies its own rules. */
@Injectable()
export class SignClient {
  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  /** The draft request on a frozen PDF; Sign locks the PDF in Drive. A retry with the same key gives the first. */
  async createDraft(
    bearer: string,
    body: {
      fileUrn: string;
      version?: number;
      title: string;
      sourceFileUrn: string;
      originUrn?: string;
      signers: SignerInput[];
      idempotencyKey: string;
    },
  ): Promise<SignDraft> {
    let res: Response;
    try {
      res = await fetch(`${this.cfg.appUrls.sign.replace(/\/$/, '')}/api/requests`, {
        method: 'POST',
        headers: { Authorization: bearer, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, defaultSignaturePlacement: true }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new SignError(502, 'Sign is not reachable');
    }
    if (!res.ok) throw new SignError(res.status, `Sign answered ${res.status}`);
    return (await res.json()) as SignDraft;
  }

  /** Where the person completes the draft (Sign's wizard, step 2). */
  signUrl = (draftId: string) => `${this.cfg.appUrls.sign.replace(/\/$/, '')}/requests/${draftId}`;
}
