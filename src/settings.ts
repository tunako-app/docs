import { Inject, Injectable } from '@nestjs/common';
import { Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { type Kind } from './formats';

export interface AdminSettings {
  allowedFormats: Record<Kind, string[]>;
  defaultFormats: { text: string; spreadsheet: string; presentation: string };
  whoCreates: 'everyone' | 'managers' | 'admins';
  maxFileSizeMb: 50 | 100 | 250 | 500;
  externalSharing: boolean;
  maxEditors: number | null;
  hideBuiltinTemplates: boolean;
  saveCoalesceSeconds: number;
  macros: 'ignored';
}

/** No ceiling of editors (decision 4), five minutes of coalescing (the intro of the contract), 100 MB. */
export const DEFAULT_ADMIN: AdminSettings = {
  allowedFormats: {
    text: ['docx', 'odt', 'rtf', 'txt'],
    spreadsheet: ['xlsx', 'ods', 'csv'],
    presentation: ['pptx', 'odp'],
  },
  defaultFormats: { text: 'docx', spreadsheet: 'xlsx', presentation: 'pptx' },
  whoCreates: 'everyone',
  maxFileSizeMb: 100,
  externalSharing: true,
  maxEditors: null,
  hideBuiltinTemplates: false,
  saveCoalesceSeconds: 300,
  macros: 'ignored',
};

export interface EngineSettings {
  kind: 'collabora';
  /** Where browsers load the editor frame from. */
  publicUrl: string;
  /** Where Docs calls the engine (discovery, conversions). */
  internalUrl: string;
  /** Where the engine calls the `/wopi` paths of Docs. */
  wopiHostUrl: string;
  adminSecretRef: string | null;
}

/** A value kept as one JSON row per key; a key never saved reads as its default (the environment's for the engine). */
@Injectable()
export class Settings {
  /** The engine's addresses from the environment, read once at boot. */
  private readonly engineFromEnv: EngineSettings;

  constructor(
    private readonly db: Db,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {
    const env = process.env;
    this.engineFromEnv = {
      kind: 'collabora',
      publicUrl: env.DOCS_ENGINE_PUBLIC_URL ?? 'http://127.0.0.1:5140',
      internalUrl: env.DOCS_ENGINE_INTERNAL_URL ?? env.DOCS_ENGINE_PUBLIC_URL ?? 'http://127.0.0.1:5140',
      wopiHostUrl: env.DOCS_WOPI_HOST_URL ?? `http://host.docker.internal:${cfg.port}`,
      adminSecretRef: null,
    };
  }

  private async raw<T>(key: string): Promise<T | null> {
    const { rows } = await this.db.query<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0]?.value ?? null;
  }

  private async save(key: string, value: unknown): Promise<void> {
    await this.db.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
      [key, JSON.stringify(value)],
    );
  }

  async admin(): Promise<AdminSettings> {
    return {
      ...DEFAULT_ADMIN,
      ...((await this.raw<Partial<AdminSettings>>('admin')) ?? {}),
      macros: 'ignored',
    };
  }

  async saveAdmin(s: AdminSettings): Promise<void> {
    await this.save('admin', s);
  }

  async engine(): Promise<EngineSettings> {
    return { ...this.engineFromEnv, ...((await this.raw<Partial<EngineSettings>>('engine')) ?? {}) };
  }

  async saveEngine(e: EngineSettings): Promise<void> {
    await this.save('engine', e);
  }

  /** The `crm` and `sign` apps are "there" when the platform runs them. */
  isEnabled(app: string): boolean {
    return (this.cfg.enabledApps as string[]).includes(app);
  }
}
