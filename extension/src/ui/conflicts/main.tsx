import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ConflictsApp } from './ConflictsApp';
import '../shared.css';

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StrictMode>
      <ConflictsApp />
    </StrictMode>,
  );
}
