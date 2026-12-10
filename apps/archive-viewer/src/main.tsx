import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import '@/styles/fonts.css';
import './styles/globals.css';

// Web版（HTTPS / localhost）では PWA オフラインキャッシュ用 Service Worker を登録する
if (
  __HERITA_BUILD_MODE__ === 'web' &&
  'serviceWorker' in navigator &&
  window.location.protocol !== 'file:'
) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Service Worker 登録失敗時は通常Webアプリとして動作継続
    });
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
