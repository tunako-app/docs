import { Inject, Injectable } from '@nestjs/common';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

export class CrmError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface MergeData {
  fields: Record<string, string>;
  contacts?: Array<{
    contactId: string;
    contactUrn?: string;
    name: string;
    jobTitle?: string | null;
    role?: string;
    email?: string | null;
  }>;
  lines?: Array<{ description: string; quantity: number; unitPrice: number; taxRatePercent?: number | null }>;
}

/** The CRM's `GET /api/opportunities/{id}/merge-data` (`openapi/crm.yaml`), with the caller's token: the CRM applies its own rights. */
@Injectable()
export class CrmClient {
  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  async mergeData(bearer: string, opportunityId: string): Promise<MergeData> {
    let res: Response;
    try {
      res = await fetch(
        `${this.cfg.appUrls.crm.replace(/\/$/, '')}/api/opportunities/${encodeURIComponent(opportunityId)}/merge-data`,
        {
          headers: { Authorization: bearer },
          signal: AbortSignal.timeout(15_000),
        },
      );
    } catch {
      throw new CrmError(503, 'the CRM is not reachable');
    }
    if (!res.ok) throw new CrmError(res.status, `the CRM answered ${res.status}`);
    return (await res.json()) as MergeData;
  }
}
