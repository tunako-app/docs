import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { type Kind, MIME } from './formats';
import { textDocument } from './office/blank';
import { newId } from './util';

export const CATEGORIES = ['Courrier', 'Devis', 'Contrat', 'Compte rendu'];

export interface Builtin {
  key: string;
  name: string;
  description: string;
  kind: Kind;
  format: 'odt';
  category: string;
  mergeSource: 'none' | 'crm-opportunity';
  bytes: () => Buffer;
}

const odt = (title: string, lines: string[]) => textDocument('odt', title, lines);

/** Tunako's own templates, made here (a company template is a Drive file; these have none). The admin may hide them. */
export const BUILTINS: Builtin[] = [
  {
    key: 'professional-letter',
    name: 'Lettre professionnelle',
    description: 'Une lettre avec expéditeur, destinataire, objet et formule de politesse.',
    kind: 'text',
    format: 'odt',
    category: 'Courrier',
    mergeSource: 'crm-opportunity',
    bytes: () =>
      odt('Lettre', [
        '{{account.name}}',
        '{{account.address}}',
        'À l’attention de {{contact.fullName}}',
        'Objet : {{opportunity.name}}',
        'Madame, Monsieur,',
        'Veuillez agréer, Madame, Monsieur, l’expression de nos salutations distinguées.',
      ]),
  },
  {
    key: 'simple-minutes',
    name: 'Compte rendu simple',
    description: 'Participants, points abordés, décisions et actions.',
    kind: 'text',
    format: 'odt',
    category: 'Compte rendu',
    mergeSource: 'none',
    bytes: () =>
      odt('Compte rendu', ['Date :', 'Participants :', 'Points abordés', 'Décisions', 'Actions à suivre']),
  },
  {
    key: 'service-contract',
    name: 'Contrat de prestation',
    description: 'Un contrat de prestation de services à compléter.',
    kind: 'text',
    format: 'odt',
    category: 'Contrat',
    mergeSource: 'crm-opportunity',
    bytes: () =>
      odt('Contrat de prestation de services', [
        'Entre les soussignés : {{account.name}}, {{account.address}}, et le prestataire.',
        'Article 1. Objet : {{opportunity.name}}',
        'Article 2. Prix : {{opportunity.amountExclTax}} € HT',
        'Article 3. Durée et résiliation',
        'Fait en deux exemplaires.',
      ]),
  },
  {
    key: 'simple-quote',
    name: 'Devis simple',
    description: 'Un devis avec client, lignes d’offre et total hors taxes.',
    kind: 'text',
    format: 'odt',
    category: 'Devis',
    mergeSource: 'crm-opportunity',
    bytes: () =>
      odt('Devis', [
        'Client : {{account.name}}',
        'Adresse : {{account.address}}',
        'Contact : {{contact.fullName}}',
        'Objet : {{opportunity.name}}',
        '{{lines}}',
        'Total HT : {{opportunity.amountExclTax}} €',
      ]),
  },
];

export const mimeOf = (ext: string) => MIME[ext] ?? 'application/octet-stream';

/** Seeds the categories and the built-in templates once, idempotently. */
@Injectable()
export class TemplateSeed implements OnModuleInit {
  constructor(private readonly db: Db) {}

  async onModuleInit(): Promise<void> {
    await this.db.ready();
    for (const [i, name] of CATEGORIES.entries()) {
      await this.db.query(
        'INSERT INTO template_categories (id, name, position) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING',
        [newId(), name, i],
      );
    }
    for (const b of BUILTINS) {
      await this.db.query(
        `INSERT INTO templates (id, name, description, kind, format, source, category_id, builtin_key, merge_source)
         SELECT $1, $2, $3, $4, $5, 'builtin', c.id, $6, $7 FROM template_categories c WHERE c.name = $8
         ON CONFLICT (builtin_key) DO NOTHING`,
        [newId(), b.name, b.description, b.kind, b.format, b.key, b.mergeSource, b.category],
      );
    }
  }
}
