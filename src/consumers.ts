import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { EventData, TunakoEvent } from '@tunako/contracts';
import { Db, Events, Outbox } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Drive } from './drive';
import { MIME } from './formats';
import { fillTemplate } from './office/merge';
import { Sessions } from './sessions';
import { Signing } from './signing.service';
import { BUILTINS } from './templates';
import { Urns } from './urns';

export const DURABLE = 'docs-inbound';

/**
 * What the other apps tell Docs: Sign's state of a request (the signature lock of the source document), Drive's
 * trash (close the sessions of the file), ID's disabled account (revoke the tokens), and Drive's welcome folder
 * (copy the onboarding templates, DOC-028). Handlers run in the kit's inbox transaction and are idempotent.
 */
@Injectable()
export class InboundConsumers implements OnModuleInit {
  private readonly log = new Logger('InboundConsumers');

  constructor(
    private readonly events: Events,
    private readonly outbox: Outbox,
    private readonly db: Db,
    private readonly signing: Signing,
    private readonly sessions: Sessions,
    private readonly drive: Drive,
    private readonly urns: Urns,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.events.subscribe({
      durable: DURABLE,
      subjects: [
        'app.tunako.sign.request.sent',
        'app.tunako.sign.request.completed',
        'app.tunako.sign.request.refused',
        'app.tunako.sign.request.cancelled',
        'app.tunako.sign.request.expired',
        'app.tunako.drive.file.trashed',
        'app.tunako.drive.lifecycle.reported',
        'app.tunako.id.user.disabled',
      ],
      handler: (event, tx) => this.handle(event, tx),
    });
  }

  async handle(event: TunakoEvent, tx: PoolClient): Promise<void> {
    switch (event.type) {
      case 'app.tunako.sign.request.sent': {
        const d = event.data as EventData<'app.tunako.sign.request.sent'>;
        return this.signing.markPending(d.requestUrn, d.sourceFileUrn ?? null);
      }
      case 'app.tunako.sign.request.completed': {
        const d = event.data as EventData<'app.tunako.sign.request.completed'>;
        return this.signing.markSigned(
          d.requestUrn,
          d.sourceFileUrn ?? null,
          d.signedFileUrn,
          d.completedAt,
          d.signers.map((s) => s.name),
        );
      }
      case 'app.tunako.sign.request.refused':
      case 'app.tunako.sign.request.cancelled':
      case 'app.tunako.sign.request.expired': {
        const d = event.data as EventData<'app.tunako.sign.request.refused'>;
        return this.signing.markClosed(d.requestUrn);
      }
      case 'app.tunako.drive.file.trashed': {
        const d = event.data as EventData<'app.tunako.drive.file.trashed'>;
        if (d.itemUrn.includes(':drive:file:')) await this.sessions.revokeFile(this.urns.idOf(d.itemUrn));
        return;
      }
      case 'app.tunako.id.user.disabled': {
        const d = event.data as EventData<'app.tunako.id.user.disabled'>;
        await this.sessions.revokeUser(d.userId);
        return;
      }
      case 'app.tunako.drive.lifecycle.reported':
        return this.welcome(event.data as EventData<'app.tunako.drive.lifecycle.reported'>, tx);
      default:
    }
  }

  /** The welcome folder exists: copy the templates marked `onboarding` into it, once per person and template. */
  private async welcome(d: EventData<'app.tunako.drive.lifecycle.reported'>, tx: PoolClient): Promise<void> {
    const folderUrn = d.urns?.welcomeFolder;
    if (d.phase !== 'arrival' || d.status !== 'done' || !folderUrn) return;
    const { rows: templates } = await this.db.query<{
      id: string;
      name: string;
      file_id: string | null;
      builtin_key: string | null;
      created_by: string | null;
      format: string;
    }>('SELECT id, name, file_id, builtin_key, created_by, format FROM templates WHERE onboarding');
    if (templates.length === 0) return; // nothing to copy: nothing to report
    let failure: string | null = null;
    try {
      const folderId = this.urns.idOf(folderUrn);
      // The welcome folder belongs to the person who arrives: Docs writes in it as them (act-as).
      const owner = (await this.drive.folder({ service: true }, folderId).catch(() => null))?.ownerId;
      if (!owner) throw new Error('the welcome folder has no owner Docs can act for');
      for (const t of templates) {
        const done = await this.db.query(
          'SELECT 1 FROM onboarding_copies WHERE employee_urn = $1 AND template_id = $2',
          [d.employeeUrn, t.id],
        );
        if (done.rows[0]) continue;
        const bytes = t.builtin_key
          ? (BUILTINS.find((b) => b.key === t.builtin_key)?.bytes() as Buffer)
          : await this.drive.download({ actAs: t.created_by as string }, t.file_id as string);
        const file = await this.drive.upload(
          { actAs: owner },
          folderId,
          `${t.name}.${t.format}`,
          MIME[t.format],
          fillTemplate(bytes, t.format, {}),
        );
        await this.db.query(
          'INSERT INTO onboarding_copies (employee_urn, template_id, file_id) VALUES ($1, $2, $3)',
          [d.employeeUrn, t.id, file.id],
        );
      }
    } catch (err) {
      failure = (err as Error).message;
      this.log.warn(`onboarding copies failed: ${failure}`);
    }
    await this.outbox.add(
      tx,
      'app.tunako.docs.lifecycle.reported',
      d.employeeUrn,
      {
        employeeUrn: d.employeeUrn,
        phase: 'arrival',
        status: failure ? 'failed' : 'done',
        reason: failure,
        urns: { welcomeFolder: folderUrn },
        refs: [],
      },
      'system',
    );
  }
}
