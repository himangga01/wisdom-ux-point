import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './editor/App.js';
import { HttpApiClient } from './editor/api.js';
import './styles.css';

const root = document.getElementById('root');
if (root === null) {
  throw new Error('LocalFrame root element is missing');
}

createRoot(root).render(
  <StrictMode>
    <App api={new HttpApiClient()} />
  </StrictMode>,
);
