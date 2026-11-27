import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { redirectOnLogout } from './api';
import { Overview } from './pages/Overview';
import './styles.css';

redirectOnLogout();

createRoot(document.getElementById('root')!).render(
  <StrictMode><Overview /></StrictMode>,
);
