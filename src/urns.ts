import { Inject, Injectable } from '@nestjs/common';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

/** A document is a Drive file: its URN is Drive's. Docs has no URN type of its own. */
@Injectable()
export class Urns {
  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  file = (id: string) => `urn:tunako:${this.cfg.org}:drive:file:${id}`;
  folder = (id: string) => `urn:tunako:${this.cfg.org}:drive:folder:${id}`;
  /** `<docs url>/r/<urn>`: where a Docs link goes. */
  link = (id: string) => `${this.cfg.appUrls.docs.replace(/\/$/, '')}/r/${this.file(id)}`;
  idOf = (urn: string) => urn.split(':').pop() as string;
}
