import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  Avatar,
  type Config,
  type Doc,
  Empty,
  ErrorLine,
  KIND_LABEL,
  type Kind,
  KindIcon,
  ROLE_LABEL,
  StateBadge,
  shortDate,
  useAct,
  useGet,
} from '../lib';

const NEW: Array<{ kind: Kind | 'template'; title: string; hint: string }> = [
  { kind: 'text', title: 'Document texte', hint: 'Courrier, contrat, compte rendu' },
  { kind: 'spreadsheet', title: 'Tableur', hint: 'Calculs, suivis, exports' },
  { kind: 'presentation', title: 'Présentation', hint: 'Diapositives et notes' },
  { kind: 'template', title: 'Depuis un modèle', hint: "Devis, contrat, courrier de l'entreprise" },
];

export function NewDialog({
  kind,
  onClose,
  onCreated,
}: {
  kind: Kind;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [name, setName] = useState(
    kind === 'text'
      ? 'Document sans titre'
      : kind === 'spreadsheet'
        ? 'Tableur sans titre'
        : 'Présentation sans titre',
  );
  const create = useAct<Doc, string>('POST', '/api/documents', (n) => ({ name: n, kind }));
  return (
    <div className="dc-modal" role="dialog" aria-modal="true" aria-labelledby="new-title">
      <form
        className="dc-modal__box"
        onSubmit={async (e) => {
          e.preventDefault();
          onCreated((await create.mutateAsync(name.trim())).id);
        }}
      >
        <h2 id="new-title" className="dc-h2">
          Nouveau : {KIND_LABEL[kind].toLowerCase()}
        </h2>
        <label className="dc-field">
          <span>Nom</span>
          <input className="tk-input" value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <p className="dc-hint">Le fichier est créé dans votre espace Drive.</p>
        <ErrorLine error={create.error} />
        <div className="dc-modal__actions">
          <button type="button" className="tk-btn" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="tk-btn tk-btn--primary" disabled={create.isPending}>
            Créer
          </button>
        </div>
      </form>
    </div>
  );
}

function Row({ doc, shared }: { doc: Doc; shared?: boolean }) {
  const star = useAct<unknown, boolean>(
    doc.favorite ? 'DELETE' : 'POST',
    `/api/favorites/${doc.id}`,
    undefined,
    'drive',
  );
  return (
    <tr>
      <td>
        <Link to={`/doc/${doc.id}`} className="dc-name">
          <KindIcon kind={doc.kind} />
          <span>{doc.name}</span>
        </Link>{' '}
        <StateBadge doc={doc} />
      </td>
      {shared ? (
        <>
          <td>
            <Avatar name={doc.share?.sharedBy ?? '?'} size={24} /> {doc.share?.sharedBy}
          </td>
          <td>
            <span className="dc-chip">{ROLE_LABEL[doc.myRole]}</span>
          </td>
          <td>{shortDate(doc.share?.sharedAt)}</td>
        </>
      ) : (
        <>
          <td>{KIND_LABEL[doc.kind]}</td>
          <td>{doc.folder?.name ? `📁 ${doc.folder.name}` : ''}</td>
          <td>
            {doc.lastModifiedBy ? (
              <>
                <Avatar name={doc.lastModifiedBy} size={24} /> {doc.lastModifiedBy}
              </>
            ) : null}
          </td>
          <td>{shortDate(doc.lastModifiedAt)}</td>
          <td>
            <button
              type="button"
              className="tk-btn dc-icon-btn"
              aria-pressed={!!doc.favorite}
              aria-label={
                doc.favorite ? `Retirer ${doc.name} des favoris` : `Ajouter ${doc.name} aux favoris`
              }
              onClick={() => star.mutate(true)}
            >
              {doc.favorite ? '★' : '☆'}
            </button>
          </td>
        </>
      )}
    </tr>
  );
}

function Table({ docs, shared }: { docs: Doc[]; shared?: boolean }) {
  if (docs.length === 0)
    return (
      <Empty>
        {shared ? "Rien n'a été partagé avec vous pour l'instant." : "Aucun document pour l'instant."}
      </Empty>
    );
  return (
    <div className="dc-tablewrap">
      <table className="dc-table">
        <thead>
          <tr>
            <th scope="col">Nom</th>
            {shared ? (
              <>
                <th scope="col">Partagé par</th>
                <th scope="col">Votre droit</th>
                <th scope="col">Date</th>
              </>
            ) : (
              <>
                <th scope="col">Type</th>
                <th scope="col">Emplacement dans Drive</th>
                <th scope="col">Modifié par</th>
                <th scope="col">Dernière modification</th>
                <th scope="col">
                  <span className="dc-sr">Favori</span>
                </th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {docs.map((d) => (
            <Row key={d.id} doc={d} shared={shared} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Home({ view, onNew }: { view: 'home' | 'recent' | 'shared'; onNew: (k: Kind) => void }) {
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const query = `&q=${encodeURIComponent(q)}${kind ? `&kind=${kind}` : ''}`;
  const config = useGet<Config>('/api/config');
  const recent = useGet<{ items: Doc[] }>(view === 'shared' ? null : `/api/documents?scope=recent${query}`);
  const shared = useGet<{ items: Doc[] }>(view === 'recent' ? null : `/api/documents?scope=shared${query}`);
  const canCreate = config.data?.canCreate !== false;
  return (
    <div className="dc-page">
      <div className="dc-head">
        <div>
          <h1 className="dc-h1">
            {view === 'shared' ? 'Partagés avec moi' : view === 'recent' ? 'Récents' : 'Docs'}
          </h1>
          <p className="dc-lead">
            Vos documents, tableurs et présentations, stockés dans Drive et modifiables à plusieurs.
          </p>
        </div>
        <div className="dc-filters">
          <label className="dc-field">
            <span>Rechercher un document</span>
            <input
              className="tk-input"
              type="search"
              placeholder="Titre"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </label>
          <label className="dc-field">
            <span>Type</span>
            <select className="tk-input" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">Tous les types</option>
              <option value="text">Document texte</option>
              <option value="spreadsheet">Tableur</option>
              <option value="presentation">Présentation</option>
            </select>
          </label>
        </div>
      </div>
      {config.data && !config.data.engineAvailable ? (
        <p className="dc-banner dc-banner--warn" role="status">
          Édition indisponible : le moteur ne répond pas. Les documents restent lisibles.
        </p>
      ) : null}
      {view === 'home' && canCreate ? (
        <section aria-labelledby="new-h">
          <h2 className="dc-h2" id="new-h">
            Nouveau
          </h2>
          <div className="dc-cards">
            {NEW.map((n) => (
              <button
                key={n.title}
                type="button"
                className="dc-card"
                onClick={() => (n.kind === 'template' ? nav('/templates') : onNew(n.kind))}
              >
                <strong>{n.title}</strong>
                <span>{n.hint}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
      {view !== 'shared' ? (
        <section aria-labelledby="recent-h">
          <h2 className="dc-h2" id="recent-h">
            Récents
          </h2>
          <ErrorLine error={recent.error} />
          <Table docs={recent.data?.items ?? []} />
          <p className="dc-hint">
            Les documents signés sont verrouillés : la version signée n'est plus modifiable.
          </p>
        </section>
      ) : null}
      {view !== 'recent' ? (
        <section aria-labelledby="shared-h">
          <h2 className="dc-h2" id="shared-h">
            Partagés avec moi
          </h2>
          <p className="dc-lead">Documents que d'autres vous ont ouverts, selon votre droit.</p>
          <Table docs={shared.data?.items ?? []} shared />
        </section>
      ) : null}
    </div>
  );
}
