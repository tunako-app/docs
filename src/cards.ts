import { Injectable } from '@nestjs/common';
import { type Card, type CardProvider, MissingRefError } from '@tunako/nest';

/**
 * `GET /api/refs/describe` is served for uniformity and answers 404 `{ urn, missing: true }` to anything: Docs has
 * no URN type, a document is a `drive:file` and its card is Drive's.
 */
@Injectable()
export class DocsCards implements CardProvider {
  async describe(): Promise<Card> {
    throw new MissingRefError();
  }
}
