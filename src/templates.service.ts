import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { Audit } from './audit';
import { type Caller, DocumentsService } from './documents.service';
import { Drive, DriveError } from './drive';
import { extOf, kindOfExt } from './formats';
import { templateFields } from './office/merge';
import { Settings } from './settings';
import { BUILTINS } from './templates';
import { Urns } from './urns';
import { asBody, type Body, bad, newId, oneOf, str } from './util';

interface Row {
  id: string;
  name: string;
  description: string | null;
  kind: string;
  format: string;
  source: 'company' | 'builtin';
  file_id: string | null;
  builtin_key: string | null;
  merge_source: string;
  onboarding: boolean;
  updated_at: Date;
  created_by: string | null;
  category_id: string;
  category_name: string;
  category_position: number;
}

const SELECT = `SELECT t.*, c.id AS category_id, c.name AS category_name, c.position AS category_position
  FROM templates t JOIN template_categories c ON c.id = t.category_id`;

/** The fields a template may use, by source: the names go between double braces in the template file. */
export const MERGE_FIELDS = [
  {
    name: 'account.name',
    label: 'Nom du client',
    example: 'Verdier Menuiseries',
    source: 'crm-opportunity',
    kind: 'text',
  },
  {
    name: 'account.address',
    label: 'Adresse du client',
    example: '14 rue de la Filature, 69100 Villeurbanne',
    source: 'crm-opportunity',
    kind: 'text',
  },
  {
    name: 'account.siren',
    label: 'SIREN du client',
    example: '123 456 789',
    source: 'crm-opportunity',
    kind: 'text',
  },
  {
    name: 'contact.fullName',
    label: 'Nom du contact',
    example: 'Hélène Verdier',
    source: 'crm-opportunity',
    kind: 'text',
  },
  {
    name: 'opportunity.name',
    label: 'Nom de l’opportunité',
    example: 'Parc de fenêtres Villeurbanne',
    source: 'crm-opportunity',
    kind: 'text',
  },
  {
    name: 'opportunity.amountExclTax',
    label: 'Montant hors taxes',
    example: '15 350',
    source: 'crm-opportunity',
    kind: 'number',
  },
  { name: 'lines', label: 'Lignes d’offre', example: '4 lignes', source: 'crm-opportunity', kind: 'table' },
] as const;

@Injectable()
export class TemplatesService {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly drive: Drive,
    private readonly docs: DocumentsService,
    private readonly settings: Settings,
    private readonly audit: Audit,
    private readonly urns: Urns,
  ) {}

  private shape(r: Row) {
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      kind: r.kind,
      format: r.format,
      source: r.source,
      category: { id: r.category_id, name: r.category_name, position: r.category_position },
      fileUrn: r.file_id ? this.urns.file(r.file_id) : null,
      mergeSource: r.merge_source,
      onboarding: r.onboarding,
      updatedAt: r.updated_at.toISOString(),
      previewPages: null,
    };
  }

  async categories() {
    const { rows } = await this.db.query<{ id: string; name: string; position: number }>(
      'SELECT * FROM template_categories ORDER BY position, name',
    );
    return rows;
  }

  async gallery(q: { category?: string; kind?: string; q?: string }) {
    const admin = await this.settings.admin();
    const { rows } = await this.db.query<Row>(
      `${SELECT} ORDER BY (t.source = 'company') DESC, c.position, t.name`,
    );
    const needle = q.q?.toLowerCase();
    const visible = rows.filter(
      (r) =>
        !(admin.hideBuiltinTemplates && r.source === 'builtin') &&
        (!q.kind || r.kind === q.kind) &&
        (!needle || r.name.toLowerCase().includes(needle)),
    );
    const counts = new Map<string, number>();
    for (const r of visible) counts.set(r.category_id, (counts.get(r.category_id) ?? 0) + 1);
    const categories = (await this.categories()).map((c) => ({ ...c, count: counts.get(c.id) ?? 0 }));
    return {
      categories,
      items: visible.filter((r) => !q.category || r.category_id === q.category).map((r) => this.shape(r)),
    };
  }

  private async row(id: string): Promise<Row> {
    const { rows } = await this.db.query<Row>(`${SELECT} WHERE t.id::text = $1`, [id]);
    if (!rows[0]) throw new NotFoundException('unknown template');
    return rows[0];
  }

  async get(id: string) {
    return this.shape(await this.row(id));
  }

  async previewMerge(u: Caller, id: string, b: Body) {
    const t = await this.row(id);
    const from = str(b, 'mergeFrom', true) as string;
    if (!this.settings.isEnabled('crm'))
      throw new UnprocessableEntityException({ error: 'source-disabled', message: 'the CRM is not enabled' });
    if (!/^urn:tunako:[a-z0-9-]+:crm:opportunity:/.test(from))
      throw new UnprocessableEntityException({
        error: 'unsupported-source',
        message: 'that kind of source is not supported',
      });
    const data = await this.docs.mergeSource(u, from);
    const names = await this.fieldsOf(t);
    const labels = new Map<string, string>(MERGE_FIELDS.map((f) => [f.name, f.label]));
    const filled = (n: string) =>
      n === 'lines' ? (data.lines?.length ? `${data.lines.length} lignes` : '') : (data.fields[n] ?? '');
    return {
      source: { urn: from, label: data.fields['opportunity.name'] ?? from },
      fields: names.map((n) => {
        const v = filled(n);
        return {
          name: n,
          label: labels.get(n) ?? n,
          status: v ? 'filled' : 'missing',
          ...(v ? { preview: v.slice(0, 120) } : {}),
        };
      }),
    };
  }

  /** The placeholders a template uses: read from its file (built-in templates are generated, so read from their bytes). */
  private async fieldsOf(t: Row): Promise<string[]> {
    if (t.builtin_key)
      return templateFields(
        BUILTINS.find((b) => b.key === t.builtin_key)?.bytes() ?? Buffer.alloc(0),
        t.format,
      );
    if (!t.file_id || !t.created_by) return [];
    try {
      return templateFields(await this.drive.download({ actAs: t.created_by }, t.file_id), t.format);
    } catch {
      return [];
    }
  }

  mergeFields(source?: string) {
    return source && source !== 'crm-opportunity'
      ? []
      : this.settings.isEnabled('crm')
        ? [...MERGE_FIELDS]
        : [];
  }

  // ---- admin ----

  private async fileOfUrn(u: Caller, urn: string) {
    const id = this.urns.idOf(urn);
    try {
      return await this.drive.file({ bearer: u.bearer }, id);
    } catch (err) {
      if (err instanceof DriveError && [403, 404].includes(err.status))
        throw new ForbiddenException('you may not read this file');
      throw err;
    }
  }

  async createTemplate(u: Caller, raw: unknown) {
    await this.access.requireAdmin(u.id);
    const b = asBody(raw);
    const fileUrn = str(b, 'fileUrn', true) as string;
    const name = str(b, 'name', true) as string;
    const categoryId = str(b, 'categoryId', true) as string;
    const mergeSource = oneOf(b, 'mergeSource', ['none', 'crm-opportunity'] as const) ?? 'none';
    const file = await this.fileOfUrn(u, fileUrn);
    const ext = extOf(file.name);
    const kind = kindOfExt(ext);
    const admin = await this.settings.admin();
    if (!kind || !admin.allowedFormats[kind].includes(ext)) bad(`the format ${ext} is not allowed`);
    const cat = await this.db.query('SELECT 1 FROM template_categories WHERE id::text = $1', [categoryId]);
    if (!cat.rows[0]) bad('unknown category');
    const id = newId();
    await this.db.query(
      `INSERT INTO templates (id, name, description, kind, format, source, category_id, file_id, merge_source, onboarding, created_by)
       VALUES ($1, $2, $3, $4, $5, 'company', $6, $7, $8, $9, $10)`,
      [
        id,
        name,
        str(b, 'description') ?? null,
        kind,
        ext,
        categoryId,
        file.id,
        mergeSource,
        b.onboarding === true,
        u.id,
      ],
    );
    await this.audit.log('template.added', u.id, fileUrn, { name, fileName: file.name });
    return this.get(id);
  }

  async updateTemplate(u: Caller, id: string, raw: unknown) {
    await this.access.requireAdmin(u.id);
    const b = asBody(raw);
    const t = await this.row(id);
    if (t.source === 'builtin')
      throw new ForbiddenException('a built-in template cannot be changed: hide it instead');
    const sets: string[] = [];
    const params: unknown[] = [];
    const set = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    if (typeof b.name === 'string') set('name', b.name.trim());
    if ('description' in b) set('description', b.description ?? null);
    if (typeof b.categoryId === 'string') {
      if (
        !(await this.db.query('SELECT 1 FROM template_categories WHERE id::text = $1', [b.categoryId]))
          .rows[0]
      )
        bad('unknown category');
      set('category_id', b.categoryId);
    }
    if (typeof b.mergeSource === 'string')
      set('merge_source', oneOf(b, 'mergeSource', ['none', 'crm-opportunity'] as const));
    if (typeof b.onboarding === 'boolean') set('onboarding', b.onboarding);
    if (typeof b.fileUrn === 'string') {
      const file = await this.fileOfUrn(u, b.fileUrn);
      const ext = extOf(file.name);
      const kind = kindOfExt(ext);
      if (!kind) bad(`the format ${ext} is not allowed`);
      set('file_id', file.id);
      set('format', ext);
      set('kind', kind);
      set('created_by', u.id);
    }
    if (sets.length)
      await this.db.query(
        `UPDATE templates SET ${sets.join(', ')}, updated_at = now() WHERE id::text = $${params.push(id)}`,
        params,
      );
    await this.audit.log('template.changed', u.id, t.file_id ? this.urns.file(t.file_id) : null, {
      name: t.name,
    });
    return this.get(id);
  }

  async deleteTemplate(u: Caller, id: string) {
    await this.access.requireAdmin(u.id);
    const t = await this.row(id).catch(() => null);
    if (!t) return;
    if (t.source === 'builtin')
      throw new ForbiddenException('a built-in template cannot be removed: hide it in the settings');
    await this.db.query('DELETE FROM templates WHERE id = $1', [t.id]);
    await this.audit.log('template.removed', u.id, t.file_id ? this.urns.file(t.file_id) : null, {
      name: t.name,
    });
  }

  async createCategory(u: Caller, raw: unknown) {
    await this.access.requireAdmin(u.id);
    const b = asBody(raw);
    const name = str(b, 'name', true) as string;
    if (name.length > 60) bad('name: at most 60 characters');
    const { rows: dup } = await this.db.query(
      'SELECT 1 FROM template_categories WHERE lower(name) = lower($1)',
      [name],
    );
    if (dup[0]) throw new ConflictException('a category of that name exists');
    const position = typeof b.position === 'number' ? b.position : (await this.categories()).length;
    const id = newId();
    await this.db.query('INSERT INTO template_categories (id, name, position) VALUES ($1, $2, $3)', [
      id,
      name,
      position,
    ]);
    return { id, name, position };
  }

  async updateCategory(u: Caller, id: string, raw: unknown) {
    await this.access.requireAdmin(u.id);
    const b = asBody(raw);
    const { rows } = await this.db.query<{ id: string; name: string; position: number }>(
      'SELECT * FROM template_categories WHERE id::text = $1',
      [id],
    );
    if (!rows[0]) throw new NotFoundException('unknown category');
    const name = str(b, 'name') ?? rows[0].name;
    const position = typeof b.position === 'number' ? b.position : rows[0].position;
    await this.db.query('UPDATE template_categories SET name = $1, position = $2 WHERE id = $3', [
      name,
      position,
      rows[0].id,
    ]);
    return { id: rows[0].id, name, position };
  }

  async deleteCategory(u: Caller, id: string) {
    await this.access.requireAdmin(u.id);
    const used = await this.db.query('SELECT 1 FROM templates WHERE category_id::text = $1 LIMIT 1', [id]);
    if (used.rows[0]) throw new ConflictException('templates are still in this category');
    await this.db.query('DELETE FROM template_categories WHERE id::text = $1', [id]);
  }
}
