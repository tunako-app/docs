import '@tunako/ui/styles.css';
import '@tunako/react/styles.css';
import { TunakoApp } from '@tunako/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import './docs.css';

const root = document.getElementById('root');
if (!root) throw new Error('#root is missing');
createRoot(root).render(
  <StrictMode>
    <TunakoApp>
      <App />
    </TunakoApp>
  </StrictMode>,
);
