import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { newId } from './util';

/** The Docs journal (`/api/admin/audit`): what has no event of its own (an opening, an export, a setting). */
@Injectable()
export class Audit {
  constructor(private readonly db: Db) {}

  log(type: string, actorId: string, subject: string | null = null, detail: Record<string, unknown> = {}) {
    return this.db.query(
      'INSERT INTO audit (id, type, actor_id, subject, detail) VALUES ($1, $2, $3, $4, $5)',
      [newId(), type, actorId, subject, JSON.stringify(detail)],
    );
  }
}
