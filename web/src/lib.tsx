import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, useApi } from '@tunako/react';
import { type ReactNode, useMemo } from 'react';

// ---- types: what the pages read from the API (openapi/docs.yaml, and drive.yaml for shares and versions) ----

export type Kind = 'text' | 'spreadsheet' | 'presentation';
export type Level = 'reader' | 'commenter' | 'editor' | 'owner';

export interface SignatureState {
  status: 'pending' | 'signed';
  requestUrn: string;
  signedFileUrn?: string | null;
  signedAt?: string | null;
  signedBy?: string[];
}
export interface Doc {
  fileUrn: string;
  id: string;
  name: string;
  kind: Kind;
  format: string;
  size: number;
  version: number;
  folder?: { id: string; name: string; path?: string };
  ownerId?: string;
  lastModifiedBy?: string | null;
  lastModifiedAt?: string;
  myRole: Level;
  state: 'idle' | 'editing' | 'signature-pending' | 'signed';
  /** User ids with an open editor session. */
  editors?: string[];
  unsupported?: number;
  signature?: SignatureState | null;
  share?: { sharedBy: string; sharedAt: string };
  favorite?: boolean;
}
export interface Config {
  canCreate: boolean;
  formats: Record<Kind, string[]>;
  defaultFormats: Record<Kind, string>;
  maxFileSizeBytes: number;
  externalSharing: boolean;
  maxEditors: number | null;
  engineAvailable: boolean;
  apps: { sign?: boolean; crm?: boolean; invoicerr?: boolean; drive?: boolean };
}
export interface Finding {
  kind: string;
  count: number;
  detail?: string;
}
export interface Session {
  id: string;
  name: string;
  kind: Kind;
  version?: number;
  access: 'edit' | 'comment' | 'read';
  reason: string | null;
  editor: { url: string; method: 'POST'; fields: Record<string, string> };
  token: { accessToken: string; expiresAt: string };
  user: { id: string; name: string; color?: string };
  editors?: Array<{ userId: string; name: string; color?: string; access: string }>;
  unsupported?: Finding[];
  signature?: SignatureState | null;
  compare?: { baseVersion: number; additions: number; deletions: number } | null;
}
export interface Template {
  id: string;
  name: string;
  description?: string | null;
  kind: Kind;
  format: string;
  source: 'company' | 'builtin';
  category: { id: string; name: string };
  mergeSource: 'none' | 'crm-opportunity';
  onboarding: boolean;
  updatedAt: string;
}
export interface Thread {
  id: string;
  resolved: boolean;
  anchorText?: string | null;
  location?: string | null;
  comments: Array<{ id: string; authorName?: string; createdAt: string; text: string }>;
}
export interface DriveVersion {
  version: number;
  size: number;
  label?: string | null;
  createdAt: string;
  createdBy: string;
}
export interface DriveShare {
  id?: string;
  subjectType?: string;
  subjectId?: string;
  userId?: string;
  name?: string;
  role: string;
}

// ---- API access: every query key starts with the app, so the live stream refreshes it ----

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type App = 'docs' | 'drive';

function useSend(app: App) {
  const api = useApi(app);
  return useMemo(
    () => ({
      async send<T>(method: Method, path: string, body?: unknown): Promise<T> {
        if (method === 'GET') return api.get<T>(path);
        if (method === 'POST') return api.post<T>(path, body);
        if (method === 'PUT') return api.put<T>(path, body);
        if (method === 'PATCH') return api.patch<T>(path, body);
        return api.del<T>(path);
      },
    }),
    [api],
  );
}

export const useDocs = () => useSend('docs');

export function useGet<T>(
  path: string | null,
  options: { app?: App; enabled?: boolean; refetchMs?: number } = {},
) {
  const app = options.app ?? 'docs';
  const c = useSend(app);
  return useQuery({
    queryKey: [app, path],
    queryFn: () => c.send<T>('GET', path as string),
    enabled: path !== null && options.enabled !== false,
    refetchInterval: options.refetchMs,
  });
}

/** A write, then every query of that app is read again. */
export function useAct<T = unknown, V = unknown>(
  method: Method,
  path: string | ((v: V) => string),
  body?: (v: V) => unknown,
  app: App = 'docs',
) {
  const c = useSend(app);
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: V) => c.send<T>(method, typeof path === 'function' ? path(v) : path, body ? body(v) : v),
    onSuccess: () => qc.invalidateQueries({ queryKey: [app] }),
  });
}

const REASONS: Record<string, string> = {
  'engine-unavailable': "L'éditeur ne répond pas : la lecture seule reste possible.",
  'drive-unavailable': 'Drive est indisponible : rien ne peut être ouvert ni enregistré.',
  'signature-in-progress': 'Une signature est déjà en cours sur ce document.',
  'no-connector': "Invoicerr n'est pas connecté.",
  'no-lines': "Aucune ligne n'a été trouvée dans le document.",
  'no-customer': "Aucun client n'a été trouvé : indiquez-le.",
};

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const b = err.body as { message?: string | string[]; error?: string } | string | undefined;
    if (typeof b === 'object' && b?.error && REASONS[b.error]) return REASONS[b.error];
    const m = typeof b === 'string' ? b : b?.message;
    return `${Array.isArray(m) ? m.join(' ; ') : (m ?? 'Erreur')} (${err.status})`;
  }
  return err instanceof Error ? err.message : String(err);
}

// ---- small helpers ----

export const KIND_LABEL: Record<Kind, string> = {
  text: 'Document texte',
  spreadsheet: 'Tableur',
  presentation: 'Présentation',
};

export const initials = (name: string) =>
  name
    .split(/[\s.@]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');

export function Avatar({ name, size = 32 }: { name: string; size?: number }) {
  return (
    <span
      className="dc-avatar"
      style={{ width: size, height: size, fontSize: size * 0.36 }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

export const KindIcon = ({ kind }: { kind: Kind }) => (
  <span className="dc-kind" aria-hidden="true">
    {kind === 'text' ? '¶' : kind === 'spreadsheet' ? '▦' : '▭'}
  </span>
);

export const Empty = ({ children }: { children: ReactNode }) => <p className="dc-empty">{children}</p>;

export function ErrorLine({ error }: { error: unknown }) {
  return error ? (
    <p className="tk-error" role="alert">
      {errorText(error)}
    </p>
  ) : null;
}

export const longDate = (iso: string) =>
  new Date(iso).toLocaleString('fr-FR', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

export function shortDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString())
    return `Aujourd'hui, ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
}

export const ROLE_LABEL: Record<string, string> = {
  owner: 'Propriétaire',
  editor: 'Éditeur',
  commenter: 'Commentateur',
  reader: 'Lecteur',
};

/** Badges of a line: signature and presence say it in words, never by colour alone. */
export function StateBadge({ doc }: { doc: Doc }) {
  if (doc.state === 'signed') return <span className="dc-badge dc-badge--ok">✓ Signé</span>;
  if (doc.state === 'signature-pending')
    return <span className="dc-badge dc-badge--warn">Signature en cours</span>;
  if (doc.state === 'editing') return <span className="dc-badge dc-badge--info">En édition</span>;
  return null;
}
