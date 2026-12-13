import { useState } from 'react';
import { useNavigate } from 'react-router';
import { type Config, type Doc, Empty, ErrorLine, KIND_LABEL, type Template, useAct, useGet } from '../lib';

interface Gallery {
  categories: Array<{ id: string; name: string; count?: number }>;
  items: Template[];
}
interface Preview {
  source: { urn: string; label: string };
  fields: Array<{ name: string; label: string; status: 'filled' | 'missing'; preview?: string }>;
}

function UseDialog({ tpl, crm, onClose }: { tpl: Template; crm: boolean; onClose: () => void }) {
  const nav = useNavigate();
  const [name, setName] = useState(tpl.name);
  const [opp, setOpp] = useState('');
  const merge = tpl.mergeSource === 'crm-opportunity' && crm;
  const oppUrn = opp.trim();
  const preview = useGet<Preview>(null);
  const check = useAct<Preview, string>('POST', `/api/templates/${tpl.id}/merge-preview`, (u) => ({
    mergeFrom: u,
  }));
  const create = useAct<Doc, void>('POST', '/api/documents', () => ({
    name,
    templateId: tpl.id,
    ...(merge && oppUrn ? { mergeFrom: oppUrn } : {}),
  }));
  void preview;
  return (
    <div className="dc-modal" role="dialog" aria-modal="true" aria-labelledby="use-title">
      <form
        className="dc-modal__box dc-modal__box--wide"
        onSubmit={async (e) => {
          e.preventDefault();
          nav(`/doc/${(await create.mutateAsync()).id}`);
        }}
      >
        <h2 id="use-title" className="dc-h2">
          {merge ? 'Créer un document depuis une opportunité' : 'Utiliser ce modèle'}
        </h2>
        <p className="dc-hint">Modèle : {tpl.name}</p>
        <label className="dc-field">
          <span>Nom du document</span>
          <input className="tk-input" value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        {merge ? (
          <>
            <label className="dc-field">
              <span>Opportunité du CRM (lien ou URN)</span>
              <input
                className="tk-input"
                value={opp}
                placeholder="urn:tunako:…:crm:opportunity:…"
                onChange={(e) => setOpp(e.target.value)}
                onBlur={() => oppUrn && check.mutate(oppUrn)}
              />
            </label>
            <ErrorLine error={check.error} />
            {check.data ? (
              <div>
                <p className="dc-eyebrow">Ce qui sera rempli</p>
                <ul className="dc-merge">
                  {check.data.fields.map((f) => (
                    <li key={f.name}>
                      <strong>{f.label}</strong>
                      <span
                        className={`dc-badge ${f.status === 'filled' ? 'dc-badge--ok' : 'dc-badge--warn'}`}
                      >
                        {f.status === 'filled' ? '✓ Rempli' : 'À compléter'}
                      </span>
                      {f.preview ? <small>{f.preview}</small> : null}
                    </li>
                  ))}
                </ul>
                <p className="dc-hint">
                  Les autres champs restent à compléter dans le document. Le document est une copie du modèle
                  : le modèle ne change pas.
                </p>
              </div>
            ) : null}
          </>
        ) : null}
        <ErrorLine error={create.error} />
        <div className="dc-modal__actions">
          <button type="button" className="tk-btn" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="tk-btn tk-btn--primary" disabled={create.isPending}>
            ✓ Créer
          </button>
        </div>
      </form>
    </div>
  );
}

export function Templates() {
  const [cat, setCat] = useState('');
  const [q, setQ] = useState('');
  const [use, setUse] = useState<Template | null>(null);
  const config = useGet<Config>('/api/config');
  const g = useGet<Gallery>(`/api/templates?q=${encodeURIComponent(q)}`);
  const items = (g.data?.items ?? []).filter((t) => !cat || t.category.id === cat);
  const total = g.data?.items.length ?? 0;
  const section = (title: string, hint: string, list: Template[]) =>
    list.length ? (
      <section aria-label={title}>
        <h2 className="dc-h2">{title}</h2>
        <p className="dc-lead">{hint}</p>
        <div className="dc-cards dc-cards--tpl">
          {list.map((t) => (
            <article key={t.id} className="dc-tpl">
              <div className="dc-tpl__thumb" aria-hidden="true" />
              <h3>{t.name}</h3>
              <p>
                {KIND_LABEL[t.kind]} · .{t.format}
                {t.description ? ` · ${t.description}` : ''}
              </p>
              <span className={`dc-chip ${t.source === 'company' ? 'dc-chip--info' : ''}`}>
                {t.source === 'company' ? "Modèle de l'entreprise" : 'Modèle Tunako'}
              </span>
              <button
                type="button"
                className={`tk-btn ${t.mergeSource === 'crm-opportunity' && config.data?.apps.crm ? 'tk-btn--primary' : ''}`}
                onClick={() => setUse(t)}
              >
                {t.mergeSource === 'crm-opportunity' && config.data?.apps.crm
                  ? 'Créer depuis une opportunité'
                  : 'Utiliser ce modèle'}
              </button>
            </article>
          ))}
        </div>
      </section>
    ) : null;
  return (
    <div className="dc-page">
      <div className="dc-head">
        <div>
          <h1 className="dc-h1">Modèles</h1>
          <p className="dc-lead">Les modèles de l'entreprise d'abord, gérés par les administrateurs.</p>
        </div>
        <label className="dc-field">
          <span>Rechercher un modèle</span>
          <input className="tk-input" type="search" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>
      <div className="dc-pills" role="group" aria-label="Catégories">
        <button type="button" className="dc-pill" aria-pressed={cat === ''} onClick={() => setCat('')}>
          Tous {total}
        </button>
        {g.data?.categories.map((c) => (
          <button
            key={c.id}
            type="button"
            className="dc-pill"
            aria-pressed={cat === c.id}
            onClick={() => setCat(c.id)}
          >
            {c.name} {c.count}
          </button>
        ))}
      </div>
      <ErrorLine error={g.error} />
      {items.length === 0 ? <Empty>Aucun modèle.</Empty> : null}
      {section(
        "Modèles de l'entreprise",
        'Par catégorie. La carte du devis propose le remplissage depuis le CRM.',
        items.filter((t) => t.source === 'company'),
      )}
      {section(
        'Modèles Tunako',
        "Fournis avec Docs. L'administrateur peut les masquer.",
        items.filter((t) => t.source === 'builtin'),
      )}
      {use ? <UseDialog tpl={use} crm={!!config.data?.apps.crm} onClose={() => setUse(null)} /> : null}
    </div>
  );
}
