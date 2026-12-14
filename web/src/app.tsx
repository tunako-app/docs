import { AppMark, type CreateAction, TunakoBar, useIsAdmin } from '@tunako/react';
import { useState } from 'react';
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from 'react-router';
import { useDocs } from './lib';
import { Admin } from './pages/admin';
import { EditorPage } from './pages/editor';
import { Home, NewDialog } from './pages/home';
import { Templates } from './pages/templates';

const TABS = [
  { to: '/', label: 'Accueil', match: (p: string) => p === '/' },
  { to: '/recents', label: 'Récents', match: (p: string) => p.startsWith('/recents') },
  { to: '/shared', label: 'Partagés avec moi', match: (p: string) => p.startsWith('/shared') },
  { to: '/templates', label: 'Modèles', match: (p: string) => p.startsWith('/templates') },
  { to: '/admin', label: 'Administration', match: (p: string) => p.startsWith('/admin'), admin: true },
];

function Header({ admin, onNew }: { admin: boolean; onNew: () => void }) {
  const { pathname } = useLocation();
  return (
    <div className="dc-appbar">
      <Link to="/" className="dc-appbar__name">
        <AppMark app="docs" size={28} />
        Docs
      </Link>
      <nav aria-label="Docs">
        {TABS.filter((t) => !t.admin || admin).map((t) => (
          <Link key={t.to} to={t.to} aria-current={t.match(pathname) ? 'page' : undefined}>
            {t.label}
          </Link>
        ))}
      </nav>
      <button type="button" className="tk-btn tk-btn--primary dc-appbar__new" onClick={onNew}>
        + Nouveau document
      </button>
    </div>
  );
}

/** `/r/<drive file urn>` is where a Docs link goes: open the document. */
function Reference() {
  const { '*': rest } = useParams();
  const id = (rest ?? '').split(':').slice(5).join(':');
  return <Navigate to={id ? `/doc/${id}` : '/'} replace />;
}

const PATHS = { profile: '/account/profile' };

export function App() {
  const docs = useDocs();
  const admin = useIsAdmin(async () => {
    try {
      await docs.send('GET', '/api/admin/settings');
      return true;
    } catch {
      return false;
    }
  });
  return (
    <BrowserRouter>
      <Shell admin={admin} />
    </BrowserRouter>
  );
}

function Shell({ admin }: { admin: boolean }) {
  const nav = useNavigate();
  const { pathname } = useLocation();
  const [creating, setCreating] = useState<null | 'text' | 'spreadsheet' | 'presentation'>(null);
  const create: CreateAction[] = [
    { app: 'docs', label: 'Document texte', onSelect: () => setCreating('text') },
    { app: 'docs', label: 'Tableur', onSelect: () => setCreating('spreadsheet') },
    { app: 'docs', label: 'Présentation', onSelect: () => setCreating('presentation') },
  ];
  const inEditor = pathname.startsWith('/doc/');
  return (
    <div className="tk-page dc-shell">
      <TunakoBar create={create} paths={PATHS} />
      {inEditor ? null : <Header admin={admin} onNew={() => setCreating('text')} />}
      <main className="dc-main" id="main">
        <Routes>
          <Route path="/" element={<Home view="home" onNew={setCreating} />} />
          <Route path="/recents" element={<Home view="recent" onNew={setCreating} />} />
          <Route path="/shared" element={<Home view="shared" onNew={setCreating} />} />
          <Route path="/templates" element={<Templates />} />
          <Route path="/doc/:id" element={<EditorPage />} />
          <Route path="/admin" element={<Admin />} />
          <Route path="/r/*" element={<Reference />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      {creating ? (
        <NewDialog kind={creating} onClose={() => setCreating(null)} onCreated={(id) => nav(`/doc/${id}`)} />
      ) : null}
    </div>
  );
}
