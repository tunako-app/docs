import { useEffect, useState } from 'react';
import { ErrorLine, KIND_LABEL, type Kind, longDate, type Template, useAct, useDocs, useGet } from '../lib';

interface Settings {
  allowedFormats: Record<Kind, string[]>;
  defaultFormats: Record<Kind, string>;
  whoCreates: string;
  maxFileSizeMb: number;
  externalSharing: boolean;
  maxEditors: number | null;
  hideBuiltinTemplates: boolean;
}
interface Engine {
  version: string | null;
  status: 'ok' | 'degraded' | 'down' | 'unknown';
  wopi?: { connected: boolean };
  openDocuments: number | null;
  openUsers: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  checkedAt: string | null;
  connectionLimitWarning?: boolean;
}
interface Report {
  totals: { files: number; clean: number; deviations: number; notOpened: number };
  items: Array<{
    fileUrn: string;
    name: string;
    result: string;
    findings?: Array<{ detail?: string; kind: string }>;
  }>;
}
const ALL: Record<Kind, string[]> = {
  text: ['docx', 'odt', 'rtf', 'txt'],
  spreadsheet: ['xlsx', 'ods', 'csv'],
  presentation: ['pptx', 'odp'],
};
const STATUS = { ok: '✓ Opérationnel', degraded: 'Dégradé', down: '✕ Hors service', unknown: 'Inconnu' };
const go = (n: number | null) => (n === null ? '-' : `${(n / 1024 ** 3).toFixed(1).replace('.', ',')} Go`);

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="dc-section">
      <h2 className="dc-h2">{title}</h2>
      {hint ? <p className="dc-lead">{hint}</p> : null}
      {children}
    </section>
  );
}

export function Admin() {
  const docs = useDocs();
  const settings = useGet<Settings>('/api/admin/settings');
  const gallery = useGet<{ categories: Array<{ id: string; name: string }>; items: Template[] }>(
    '/api/templates',
  );
  const engine = useGet<Engine>('/api/admin/engine');
  const report = useGet<Report>('/api/admin/compatibility-report?limit=6');
  const unsupported = useGet<{
    items: Array<{ kind: string; label: string; formats: string[]; handling: string }>;
    updatedOn: string;
  }>('/api/unsupported-elements');
  const [s, setS] = useState<Settings | null>(null);
  useEffect(() => {
    if (settings.data) setS(settings.data);
  }, [settings.data]);
  const save = useAct<Settings, Settings>('PUT', '/api/admin/settings', (v) => v);
  const test = useAct<{ ok: boolean; steps: Array<{ name: string; ok: boolean; message?: string }> }, void>(
    'POST',
    '/api/admin/engine/test',
  );
  const remove = useAct<unknown, string>('DELETE', (id) => `/api/admin/templates/${id}`);
  const [fileUrn, setFileUrn] = useState('');
  const [name, setName] = useState('');
  const [catId, setCatId] = useState('');
  const add = useAct('POST', '/api/admin/templates', () => ({
    fileUrn: fileUrn.trim(),
    name: name.trim(),
    categoryId: catId || gallery.data?.categories[0]?.id,
  }));
  const [exportErr, setExportErr] = useState<unknown>(null);

  if (settings.error)
    return (
      <div className="dc-page">
        <h1 className="dc-h1">Administration de Docs</h1>
        <ErrorLine error={settings.error} />
      </div>
    );
  const toggle = (k: Kind, f: string) =>
    s &&
    setS({
      ...s,
      allowedFormats: {
        ...s.allowedFormats,
        [k]: s.allowedFormats[k].includes(f)
          ? s.allowedFormats[k].filter((x) => x !== f)
          : [...s.allowedFormats[k], f],
      },
    });
  const company = (gallery.data?.items ?? []).filter((t) => t.source === 'company');
  return (
    <div className="dc-page dc-page--narrow">
      <h1 className="dc-h1">Administration de Docs</h1>
      <p className="dc-lead">
        Réglages pour toute l'organisation. Visible par les administrateurs seulement.
      </p>
      <button
        type="button"
        className="tk-btn"
        onClick={async () => {
          try {
            const out = await docs.send('GET', '/api/admin/export');
            const a = document.createElement('a');
            a.href = URL.createObjectURL(
              new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }),
            );
            a.download = 'docs-reglages.json';
            a.click();
          } catch (e) {
            setExportErr(e);
          }
        }}
      >
        Exporter les modèles et les réglages (JSON)
      </button>
      <ErrorLine error={exportErr} />

      <Section title="Modèles de l'entreprise" hint="La galerie que voient les utilisateurs, par catégorie.">
        <div className="dc-tablewrap">
          <table className="dc-table">
            <thead>
              <tr>
                <th scope="col">Modèle</th>
                <th scope="col">Catégorie</th>
                <th scope="col">Format</th>
                <th scope="col">Mis à jour</th>
                <th scope="col">
                  <span className="dc-sr">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {company.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td>{t.category.name}</td>
                  <td>.{t.format}</td>
                  <td>{longDate(t.updatedAt)}</td>
                  <td>
                    <button type="button" className="tk-btn" onClick={() => remove.mutate(t.id)}>
                      Retirer <span className="dc-sr">{t.name}</span>
                    </button>
                  </td>
                </tr>
              ))}
              {company.length === 0 ? (
                <tr>
                  <td colSpan={5}>Aucun modèle d'entreprise pour l'instant.</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <form
          className="dc-row"
          onSubmit={(e) => {
            e.preventDefault();
            add.mutate(undefined);
          }}
        >
          <label className="dc-field dc-grow">
            <span>Fichier Drive (URN)</span>
            <input
              className="tk-input"
              value={fileUrn}
              onChange={(e) => setFileUrn(e.target.value)}
              required
            />
          </label>
          <label className="dc-field">
            <span>Nom</span>
            <input className="tk-input" value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <label className="dc-field">
            <span>Catégorie</span>
            <select className="tk-input" value={catId} onChange={(e) => setCatId(e.target.value)}>
              {gallery.data?.categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="tk-btn tk-btn--primary">
            Ajouter un modèle
          </button>
        </form>
        <ErrorLine error={add.error ?? remove.error} />
        <p className="dc-hint">
          Un modèle est un fichier de Drive. L'ajouter ici le rend visible dans la galerie, par catégorie,
          pour toute l'entreprise.
        </p>
      </Section>

      {s ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(s);
          }}
        >
          <Section title="Formats autorisés" hint="Docs n'ouvre et n'enregistre que des formats ouverts.">
            <div className="dc-grid3">
              {(Object.keys(ALL) as Kind[]).map((k) => (
                <fieldset key={k} className="dc-fieldset">
                  <legend>{KIND_LABEL[k]}</legend>
                  {ALL[k].map((f) => (
                    <label key={f} className="dc-check">
                      <input
                        type="checkbox"
                        checked={s.allowedFormats[k].includes(f)}
                        onChange={() => toggle(k, f)}
                      />{' '}
                      .{f}
                    </label>
                  ))}
                  <label className="dc-field">
                    <span>Format par défaut</span>
                    <select
                      className="tk-input"
                      value={s.defaultFormats[k]}
                      onChange={(e) =>
                        setS({ ...s, defaultFormats: { ...s.defaultFormats, [k]: e.target.value } })
                      }
                    >
                      {s.allowedFormats[k].map((f) => (
                        <option key={f} value={f}>
                          .{f}
                        </option>
                      ))}
                    </select>
                  </label>
                </fieldset>
              ))}
            </div>
          </Section>
          <Section title="Droits et limites" hint="Création, partage externe et taille des fichiers.">
            <div className="dc-row">
              <label className="dc-field">
                <span>Qui peut créer un document</span>
                <select
                  className="tk-input"
                  value={s.whoCreates}
                  onChange={(e) => setS({ ...s, whoCreates: e.target.value })}
                >
                  <option value="everyone">Tout le monde</option>
                  <option value="managers">Les responsables</option>
                  <option value="admins">Les administrateurs</option>
                </select>
              </label>
              <label className="dc-field">
                <span>Taille maximale d'un fichier</span>
                <select
                  className="tk-input"
                  value={s.maxFileSizeMb}
                  onChange={(e) => setS({ ...s, maxFileSizeMb: Number(e.target.value) })}
                >
                  {[50, 100, 250, 500].map((n) => (
                    <option key={n} value={n}>
                      {n} Mo
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="dc-check">
              <input
                type="checkbox"
                checked={s.externalSharing}
                onChange={(e) => setS({ ...s, externalSharing: e.target.checked })}
              />{' '}
              Autoriser le partage externe (les droits restent ceux de Drive)
            </label>
            <label className="dc-check">
              <input
                type="checkbox"
                checked={s.hideBuiltinTemplates}
                onChange={(e) => setS({ ...s, hideBuiltinTemplates: e.target.checked })}
              />{' '}
              Masquer les modèles Tunako
            </label>
          </Section>
          <Section
            title="Co-édition"
            hint="Combien de personnes peuvent éditer le même fichier en même temps."
          >
            <fieldset className="dc-fieldset">
              <legend>Limite d'éditeurs</legend>
              <label className="dc-check">
                <input
                  type="radio"
                  name="cap"
                  checked={s.maxEditors === null}
                  onChange={() => setS({ ...s, maxEditors: null })}
                />{' '}
                Aucune limite (par défaut)
              </label>
              <label className="dc-check">
                <input
                  type="radio"
                  name="cap"
                  checked={s.maxEditors !== null}
                  onChange={() => setS({ ...s, maxEditors: 10 })}
                />{' '}
                Plafonner le nombre d'éditeurs simultanés
              </label>
              {s.maxEditors !== null ? (
                <label className="dc-field">
                  <span>Plafond d'éditeurs simultanés par document</span>
                  <input
                    className="tk-input"
                    type="number"
                    min={1}
                    value={s.maxEditors}
                    onChange={(e) => setS({ ...s, maxEditors: Math.max(1, Number(e.target.value)) })}
                  />
                </label>
              ) : null}
            </fieldset>
          </Section>
          <ErrorLine error={save.error} />
          <button type="submit" className="tk-btn tk-btn--primary" disabled={save.isPending}>
            Enregistrer les réglages
          </button>
          {save.isSuccess ? <span role="status"> ✓ Enregistré</span> : null}
        </form>
      ) : null}

      <Section title="Macros" hint="Comportement fixe.">
        <p className="dc-banner dc-banner--lock">
          🔒 <strong>Macros : ignorées, jamais exécutées.</strong> Ce réglage est fixe. Tunako n'exécute
          aucune macro (VBA ou autre). À l'ouverture d'un fichier qui en contient, un avertissement liste ce
          qui est ignoré ; les macros restent dedans, inertes.
        </p>
      </Section>

      <Section title="Éléments non pris en charge" hint="Ce que le moteur ne reproduit pas fidèlement.">
        <table className="dc-table">
          <thead>
            <tr>
              <th scope="col">Élément</th>
              <th scope="col">Formats</th>
              <th scope="col">À l'ouverture</th>
            </tr>
          </thead>
          <tbody>
            {unsupported.data?.items.map((i) => (
              <tr key={i.kind}>
                <td>{i.label}</td>
                <td>{i.formats.map((f) => `.${f}`).join(', ')}</td>
                <td>{i.handling}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section title="Moteur d'édition" hint="Le moteur qui affiche et modifie les documents dans Docs.">
        {engine.data ? (
          <>
            <p className="dc-filecard">
              <strong>Collabora Online, édition communautaire</strong>
              <span>Appelé par le protocole WOPI, ce qui permet de changer de moteur plus tard.</span>
              <span className={`dc-badge ${engine.data.status === 'ok' ? 'dc-badge--ok' : 'dc-badge--warn'}`}>
                {STATUS[engine.data.status]}
              </span>
            </p>
            <dl className="dc-facts">
              <div>
                <dt>Version</dt>
                <dd>{engine.data.version ?? '-'}</dd>
              </div>
              <div>
                <dt>Connexion WOPI</dt>
                <dd>{engine.data.wopi?.connected ? 'Active, jeton court' : 'Pas encore utilisée'}</dd>
              </div>
              <div>
                <dt>Documents ouverts</dt>
                <dd>
                  {engine.data.openDocuments ?? '-'} · {engine.data.openUsers ?? '-'} personnes
                </dd>
              </div>
              <div>
                <dt>Mémoire du moteur</dt>
                <dd>
                  {go(engine.data.memoryUsedBytes)} sur {go(engine.data.memoryTotalBytes)}
                </dd>
              </div>
            </dl>
            <button type="button" className="tk-btn" onClick={() => test.mutate()} disabled={test.isPending}>
              Tester la connexion
            </button>
            <ErrorLine error={test.error} />
            {test.data ? (
              <ul className="dc-list" role="status">
                {test.data.steps.map((st) => (
                  <li key={st.name}>
                    {st.ok ? '✓' : '✕'}{' '}
                    {
                      (
                        {
                          discovery: 'Découverte',
                          'wopi-callback': 'Rappel WOPI',
                          conversion: 'Conversion',
                        } as Record<string, string>
                      )[st.name]
                    }{' '}
                    {st.message ?? ''}
                  </li>
                ))}
              </ul>
            ) : null}
            {engine.data.connectionLimitWarning ? (
              <p className="dc-banner dc-banner--warn">
                La version communautaire peut limiter le nombre de connexions simultanées (à vérifier avant un
                déploiement sans limite). Si cela gêne, Docs peut passer à un autre moteur derrière WOPI sans
                changer vos fichiers.
              </p>
            ) : null}
          </>
        ) : (
          <ErrorLine error={engine.error} />
        )}
      </Section>

      <Section
        title="Migration des fichiers Office"
        hint="Ce qui s'est passé à l'ouverture des fichiers .docx, .xlsx et .pptx migrés."
      >
        {report.data ? (
          <>
            <p>
              <span className="dc-chip">{report.data.totals.files} fichiers ouverts</span>{' '}
              <span className="dc-badge dc-badge--ok">✓ {report.data.totals.clean} sans écart</span>{' '}
              <span className="dc-badge dc-badge--warn">{report.data.totals.deviations} avec écarts</span>{' '}
              <span className="dc-badge dc-badge--err">✕ {report.data.totals.notOpened} non ouverts</span>
            </p>
            <table className="dc-table">
              <thead>
                <tr>
                  <th scope="col">Fichier</th>
                  <th scope="col">Résultat</th>
                  <th scope="col">Écart constaté</th>
                </tr>
              </thead>
              <tbody>
                {report.data.items.map((i) => (
                  <tr key={i.fileUrn}>
                    <td>{i.name}</td>
                    <td>
                      {i.result === 'clean'
                        ? '✓ Sans écart'
                        : i.result === 'deviations'
                          ? 'Écarts'
                          : '✕ Non ouvert'}
                    </td>
                    <td>{i.findings?.map((f) => f.detail ?? f.kind).join(' ; ') || 'Aucun'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}
      </Section>
    </div>
  );
}
