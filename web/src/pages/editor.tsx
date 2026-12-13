import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import {
  Avatar,
  type Config,
  type Doc,
  type DriveShare,
  type DriveVersion,
  ErrorLine,
  KIND_LABEL,
  KindIcon,
  longDate,
  ROLE_LABEL,
  type Session,
  type Thread,
  useAct,
  useDocs,
  useGet,
} from '../lib';

interface Preview {
  pdfName: string;
  folder: { name: string };
  proposedSigners: Array<{
    name: string;
    email?: string | null;
    title?: string | null;
    role: 'signer' | 'reviewer' | 'copy';
    internal: boolean;
    userId?: string | null;
    sourceUrn?: string | null;
  }>;
}

function Modal({
  title,
  sub,
  onClose,
  children,
}: {
  title: string;
  sub?: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="dc-modal" role="dialog" aria-modal="true" aria-label={title}>
      <div className="dc-modal__box dc-modal__box--wide">
        <div className="dc-modal__head">
          <div>
            <h2 className="dc-h2">{title}</h2>
            {sub ? <p className="dc-hint">{sub}</p> : null}
          </div>
          <button type="button" className="tk-btn dc-icon-btn" aria-label="Fermer" onClick={onClose}>
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Share: Drive's rights and links, shown here and changed through Drive's own endpoints. */
function ShareDialog({ doc, onClose }: { doc: Doc; onClose: () => void }) {
  const shares = useGet<DriveShare[]>(`/api/files/${doc.id}/shares`, { app: 'drive' });
  const [who, setWho] = useState('');
  const [role, setRole] = useState('reader');
  const invite = useAct('POST', `/api/files/${doc.id}/shares`, () => ({ userId: who.trim(), role }), 'drive');
  const link = useAct<{ url: string }, void>('POST', `/api/files/${doc.id}/links`, () => ({}), 'drive');
  return (
    <Modal title={`Partager « ${doc.name} »`} onClose={onClose}>
      <form
        className="dc-row"
        onSubmit={async (e) => {
          e.preventDefault();
          await invite.mutateAsync(undefined);
          setWho('');
        }}
      >
        <label className="dc-field dc-grow">
          <span>Ajouter une personne (identifiant)</span>
          <input className="tk-input" value={who} onChange={(e) => setWho(e.target.value)} required />
        </label>
        <label className="dc-field">
          <span>Droit</span>
          <select className="tk-input" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="reader">Lecteur</option>
            <option value="commenter">Commentateur</option>
            <option value="editor">Éditeur</option>
          </select>
        </label>
        <button type="submit" className="tk-btn tk-btn--primary">
          Inviter
        </button>
      </form>
      <ErrorLine error={invite.error} />
      <ul className="dc-list">
        {(shares.data ?? []).map((s, i) => (
          <li key={s.id ?? i}>
            <Avatar name={s.name ?? s.userId ?? s.subjectId ?? '?'} size={28} />
            <span className="dc-grow">{s.name ?? s.userId ?? s.subjectId}</span>
            <span className="dc-chip">{ROLE_LABEL[s.role] ?? s.role}</span>
          </li>
        ))}
      </ul>
      <div className="dc-row">
        <button type="button" className="tk-btn" onClick={() => link.mutate()}>
          Créer un lien externe
        </button>
        {link.data ? (
          <input
            className="tk-input dc-grow"
            readOnly
            aria-label="Lien"
            value={link.data.url}
            onFocus={(e) => e.currentTarget.select()}
          />
        ) : null}
      </div>
      <ErrorLine error={link.error} />
      <p className="dc-banner dc-banner--info">
        Ces droits sont ceux de Drive : ils valent aussi pour le fichier dans Drive, et un changement fait
        là-bas apparaît ici.
      </p>
      <div className="dc-modal__actions">
        <button type="button" className="tk-btn tk-btn--primary" onClick={onClose}>
          ✓ Terminé
        </button>
      </div>
    </Modal>
  );
}

function VersionsPanel({
  doc,
  onClose,
  onCompare,
}: {
  doc: Doc;
  onClose: () => void;
  onCompare: (v: number) => void;
}) {
  const versions = useGet<DriveVersion[]>(`/api/files/${doc.id}/versions`, { app: 'drive' });
  const [label, setLabel] = useState('');
  const name = useAct('PATCH', `/api/files/${doc.id}/versions/${doc.version}`, () => ({ label }), 'drive');
  const restore = useAct<unknown, number>(
    'POST',
    (v) => `/api/files/${doc.id}/versions/${v}/restore`,
    undefined,
    'drive',
  );
  const canEdit = doc.myRole === 'owner' || doc.myRole === 'editor';
  return (
    <aside className="dc-panel" aria-label="Historique des versions">
      <div className="dc-panel__head">
        <h2 className="dc-h2">Historique des versions</h2>
        <button type="button" className="tk-btn dc-icon-btn" aria-label="Fermer" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="dc-hint">
        Versions enregistrées par Drive. Les modifications sont enregistrées toutes seules.
      </p>
      {canEdit ? (
        <form
          className="dc-row"
          onSubmit={(e) => {
            e.preventDefault();
            name.mutate();
          }}
        >
          <label className="dc-field dc-grow">
            <span>Nommer la version actuelle</span>
            <input
              className="tk-input"
              value={label}
              placeholder="Par exemple : Envoyée au client"
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          <button type="submit" className="tk-btn">
            Nommer
          </button>
        </form>
      ) : null}
      <ErrorLine error={name.error ?? restore.error} />
      <ol className="dc-versions">
        {(versions.data ?? []).map((v) => (
          <li key={v.version} className={v.version === doc.version ? 'is-current' : ''}>
            <strong>{longDate(v.createdAt)}</strong>
            <span>{v.createdBy}</span>
            {v.label ? <span className="dc-chip">« {v.label} »</span> : null}
            {v.version === doc.version ? (
              <span className="dc-badge dc-badge--ok">✓ Version actuelle</span>
            ) : (
              <div className="dc-row">
                <button type="button" className="tk-btn" onClick={() => onCompare(v.version)}>
                  Comparer
                </button>
                {canEdit && doc.state === 'idle' ? (
                  <button type="button" className="tk-btn" onClick={() => restore.mutate(v.version)}>
                    Restaurer
                  </button>
                ) : null}
              </div>
            )}
          </li>
        ))}
      </ol>
      <p className="dc-hint">
        Restaurer crée une nouvelle version : la version actuelle reste dans l'historique, rien n'est perdu.
      </p>
    </aside>
  );
}

function CommentsPanel({ doc, onClose }: { doc: Doc; onClose: () => void }) {
  const [resolved, setResolved] = useState(false);
  const c = useGet<{ open: number; resolved: number; threads: Thread[] }>(
    `/api/documents/${doc.id}/comments?state=${resolved ? 'all' : 'open'}`,
    { refetchMs: 15000 },
  );
  return (
    <aside className="dc-panel" aria-label="Commentaires">
      <div className="dc-panel__head">
        <h2 className="dc-h2">
          Commentaires <small>{c.data?.open ?? 0} ouverts</small>
        </h2>
        <button type="button" className="tk-btn dc-icon-btn" aria-label="Fermer" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="dc-hint">
        Les commentaires s'écrivent dans l'éditeur ; ce panneau lit ceux du fichier enregistré.
      </p>
      <ErrorLine error={c.error} />
      {(c.data?.threads ?? []).map((t) => (
        <article key={t.id} className="dc-thread">
          {t.anchorText || t.location ? (
            <blockquote>
              {t.location ? `${t.location} · ` : ''}« {t.anchorText} »
            </blockquote>
          ) : null}
          {t.comments.map((m) => (
            <div key={m.id} className="dc-comment">
              <Avatar name={m.authorName ?? '?'} size={28} />
              <div>
                <strong>{m.authorName}</strong> <small>{longDate(m.createdAt)}</small>
                <p>{m.text}</p>
              </div>
            </div>
          ))}
          {t.resolved ? <span className="dc-badge dc-badge--ok">✓ Résolu</span> : null}
        </article>
      ))}
      {(c.data?.threads.length ?? 0) === 0 ? <p className="dc-empty">Aucun commentaire.</p> : null}
      {(c.data?.resolved ?? 0) > 0 ? (
        <p className="dc-hint">
          {c.data?.resolved} fil résolu ·{' '}
          <button type="button" className="dc-link" onClick={() => setResolved(!resolved)}>
            {resolved ? 'Masquer' : 'Afficher'} les fils résolus
          </button>
        </p>
      ) : null}
    </aside>
  );
}

function SignDialog({ doc, onClose }: { doc: Doc; onClose: () => void }) {
  const prev = useGet<Preview>(`/api/documents/${doc.id}/signature-preview`);
  const [off, setOff] = useState<Set<number>>(new Set());
  const send = useAct<{ signUrl: string }, void>(
    'POST',
    `/api/documents/${doc.id}/signature-requests`,
    () => ({
      signers: (prev.data?.proposedSigners ?? [])
        .filter((_, i) => !off.has(i))
        .map((s, i) => ({
          ...(s.userId ? { userId: s.userId } : { name: s.name, email: s.email ?? undefined }),
          ...(s.sourceUrn ? { sourceUrn: s.sourceUrn } : {}),
          role: s.role,
          step: i + 1,
        })),
    }),
  );
  return (
    <Modal title="Envoyer pour signature" sub={`« ${doc.name} »`} onClose={onClose}>
      <p className="dc-banner dc-banner--info">
        La signature porte sur une <strong>copie PDF figée</strong>, enregistrée dans Drive à côté du
        document. Le contenu qui sera signé ne peut plus changer.
      </p>
      <ErrorLine error={prev.error} />
      {prev.data ? (
        <>
          <h3 className="dc-h3">Copie à signer</h3>
          <p className="dc-filecard">
            <strong>{prev.data.pdfName}</strong>
            <span>PDF figé dans Drive · {prev.data.folder.name}</span>
          </p>
          <h3 className="dc-h3">Signataires proposés</h3>
          <p className="dc-hint">
            D'après les contacts liés à ce document dans le CRM. Vous pouvez en retirer ou en ajouter dans
            Sign.
          </p>
          <ul className="dc-list">
            {prev.data.proposedSigners.map((s, i) => (
              <li key={s.sourceUrn ?? s.userId ?? s.email ?? s.name}>
                <input
                  id={`sg-${i}`}
                  type="checkbox"
                  checked={!off.has(i)}
                  onChange={() =>
                    setOff((o) => {
                      const n = new Set(o);
                      n.has(i) ? n.delete(i) : n.add(i);
                      return n;
                    })
                  }
                />
                <label htmlFor={`sg-${i}`} className="dc-grow">
                  <Avatar name={s.name} size={28} /> <strong>{s.name}</strong>
                  {s.title || s.email ? <small> · {s.title ?? s.email}</small> : null}
                </label>
                <span className="dc-chip">{s.internal ? 'Interne' : 'Client'}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p className="dc-banner dc-banner--warn">
        Pendant la signature, le document est <strong>verrouillé en édition</strong> pour tout le monde. Il se
        déverrouille si la demande est annulée.
      </p>
      <ErrorLine error={send.error} />
      <div className="dc-modal__actions">
        <button type="button" className="tk-btn" onClick={onClose}>
          Annuler
        </button>
        <button
          type="button"
          className="tk-btn tk-btn--primary"
          disabled={send.isPending || !prev.data}
          onClick={async () => {
            const r = await send.mutateAsync();
            window.location.href = r.signUrl;
          }}
        >
          Continuer dans Sign
        </button>
      </div>
    </Modal>
  );
}

const isMobile = () => window.matchMedia('(max-width: 600px)').matches;

/** The Tunako frame around the editor: only this is ours, the editor itself is the engine's iframe. */
export function EditorPage() {
  const { id = '' } = useParams();
  const docs = useDocs();
  const doc = useGet<Doc>(`/api/documents/${id}`, { refetchMs: 10000 });
  const config = useGet<Config>('/api/config');
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [panel, setPanel] = useState<null | 'comments' | 'versions'>(null);
  const [dialog, setDialog] = useState<null | 'share' | 'sign'>(null);
  const [compare, setCompare] = useState<number | null>(null);
  const [warnOpen, setWarnOpen] = useState(true);
  const form = useRef<HTMLFormElement>(null);
  const mobile = isMobile();
  const invoice = useAct<{ reference: string; url: string }, void>(
    'POST',
    `/api/documents/${id}/invoice-drafts`,
    () => ({}),
  );

  // One session per tab; the token is renewed five minutes before it ends, the session closed with the tab.
  useEffect(() => {
    let sessionId = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    const open = async () => {
      try {
        const s = await docs.send<Session>('POST', `/api/documents/${id}/sessions`, {
          mode: compare ? 'compare' : 'edit',
          device: mobile ? 'mobile' : 'desktop',
          ...(compare ? { compareWithVersion: compare } : {}),
        });
        if (!alive) return void docs.send('DELETE', `/api/sessions/${s.id}`);
        sessionId = s.id;
        setSession(s);
        const renew = async () => {
          try {
            await docs.send('POST', `/api/sessions/${s.id}/refresh`);
            timer = setTimeout(renew, 25 * 60_000);
          } catch (e) {
            setError(e);
          }
        };
        timer = setTimeout(
          renew,
          Math.max(60_000, new Date(s.token.expiresAt).getTime() - Date.now() - 5 * 60_000),
        );
      } catch (e) {
        setError(e);
      }
    };
    void open();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      if (sessionId) void docs.send('DELETE', `/api/sessions/${sessionId}`).catch(() => undefined);
    };
  }, [id, docs, compare, mobile]);

  useEffect(() => {
    if (session) form.current?.submit();
  }, [session]);

  const d = doc.data;
  // The caller's own open editor is not a reason to hide the button (it is where the person is when they send the
  // quote): somebody else editing is, their unsaved changes would not be in the frozen PDF.
  const onlyMeEditing = d?.state === 'editing' && (d.editors ?? []).every((e) => e === session?.user.id);
  const canSign =
    !!config.data?.apps.sign &&
    (d?.myRole === 'owner' || d?.myRole === 'editor') &&
    (d?.state === 'idle' || onlyMeEditing);
  const readOnlyWhy = session?.reason
    ? (
        {
          signed: 'Lecture seule : ce document est signé.',
          'signature-pending': 'Lecture seule : une signature est en cours.',
          'no-right': 'Lecture seule : votre droit sur ce fichier ne permet pas de modifier.',
          'editors-cap': "Lecture seule : le nombre d'éditeurs simultanés est atteint.",
          'archived-folder': 'Lecture seule : le dossier est archivé.',
          mobile: 'Lecture seule sur téléphone : ouvrez le document sur ordinateur pour le modifier.',
          compare: 'Comparaison avec une version précédente.',
          'view-requested': 'Lecture seule.',
        } as Record<string, string>
      )[session.reason]
    : null;
  return (
    <div className={`dc-editor ${mobile ? 'dc-editor--mobile' : ''}`}>
      <header className="dc-ebar">
        <Link to="/" className="tk-btn dc-icon-btn" aria-label="Retour aux documents">
          ←
        </Link>
        <div className="dc-ebar__title">
          {d ? <KindIcon kind={d.kind} /> : null}
          <div>
            <h1>{d?.name ?? 'Document'}</h1>
            <p>
              {d
                ? `${d.state === 'signed' ? 'Version signée, verrouillée' : 'Enregistré dans Drive à l’instant'} · ${KIND_LABEL[d.kind].toLowerCase()}`
                : ''}
            </p>
          </div>
        </div>
        <div className="dc-ebar__presence" role="group" aria-label="Présence">
          {(session?.editors ?? []).slice(0, 5).map((e) => (
            <span key={e.userId} title={e.name}>
              <Avatar name={e.name} size={28} />
            </span>
          ))}
        </div>
        <div className="dc-ebar__actions">
          <button
            type="button"
            className="tk-btn"
            aria-pressed={panel === 'comments'}
            onClick={() => setPanel(panel === 'comments' ? null : 'comments')}
          >
            Commentaires
          </button>
          <button
            type="button"
            className="tk-btn"
            aria-pressed={panel === 'versions'}
            onClick={() => setPanel(panel === 'versions' ? null : 'versions')}
          >
            Versions
          </button>
          {canSign ? (
            <button type="button" className="tk-btn" onClick={() => setDialog('sign')}>
              Envoyer pour signature
            </button>
          ) : null}
          <button type="button" className="tk-btn tk-btn--primary" onClick={() => setDialog('share')}>
            Partager
          </button>
        </div>
      </header>
      {d?.state === 'signed' && d.signature ? (
        <div className="dc-banner dc-banner--ok" role="status">
          ✓ Signé{d.signature.signedAt ? ` le ${longDate(d.signature.signedAt)}` : ''}
          {d.signature.signedBy?.length ? ` par ${d.signature.signedBy.join(' et ')}` : ''}.
          {config.data?.apps.invoicerr ? (
            <button type="button" className="tk-btn tk-btn--primary" onClick={() => invoice.mutate()}>
              Créer la facture dans Invoicerr
            </button>
          ) : null}
        </div>
      ) : null}
      {invoice.data ? (
        <p className="dc-banner dc-banner--info" role="status">
          Brouillon créé : <a href={invoice.data.url}>{invoice.data.reference}</a>. Rien n'est envoyé.
        </p>
      ) : null}
      <ErrorLine error={invoice.error} />
      {session?.unsupported?.length && warnOpen ? (
        <div className="dc-banner dc-banner--warn" role="status">
          <span>
            <strong>Ce fichier contient des éléments non pris en charge :</strong>{' '}
            {session.unsupported.map((f) => f.detail ?? f.kind).join(' ; ')}. Le contenu n'est pas modifié.
          </span>
          <button type="button" className="dc-link" onClick={() => setWarnOpen(false)}>
            Fermer
          </button>
        </div>
      ) : null}
      {compare && session?.compare ? (
        <div className="dc-banner dc-banner--info" role="status">
          Comparaison avec la version {session.compare.baseVersion} : {session.compare.additions} ajouts,{' '}
          {session.compare.deletions} suppressions.
          <button type="button" className="tk-btn" onClick={() => setCompare(null)}>
            Quitter la comparaison
          </button>
        </div>
      ) : null}
      {readOnlyWhy && !compare ? (
        <p className="dc-banner dc-banner--lock" role="status">
          🔒 {readOnlyWhy}
        </p>
      ) : null}
      {error ? (
        <div className="dc-banner dc-banner--warn" role="alert">
          <ErrorLine error={error} />
          <a className="tk-btn" href={`/api/documents/${id}/rendition`}>
            Lire la version PDF
          </a>
        </div>
      ) : null}
      <div className="dc-work">
        <div className="dc-frame">
          {session ? (
            <form ref={form} action={session.editor.url} method="post" target="dc-engine" hidden>
              {Object.entries(session.editor.fields).map(([k, v]) => (
                <input key={k} type="hidden" name={k} value={v} />
              ))}
            </form>
          ) : null}
          <iframe
            name="dc-engine"
            title={d ? `Éditeur : ${d.name}` : 'Éditeur'}
            allow="clipboard-read; clipboard-write"
          />
        </div>
        {panel === 'comments' && d ? <CommentsPanel doc={d} onClose={() => setPanel(null)} /> : null}
        {panel === 'versions' && d ? (
          <VersionsPanel doc={d} onClose={() => setPanel(null)} onCompare={setCompare} />
        ) : null}
      </div>
      {dialog === 'share' && d ? <ShareDialog doc={d} onClose={() => setDialog(null)} /> : null}
      {dialog === 'sign' && d ? <SignDialog doc={d} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}
