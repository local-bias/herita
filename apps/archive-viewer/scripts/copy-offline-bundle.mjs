import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(__dirname, '..');
const builtHtml = resolve(appDir, 'dist-offline/index.html');
const standaloneCopy = resolve(appDir, 'dist-offline/herita-viewer.html');
const publicDownload = resolve(appDir, 'public/downloads/herita-viewer.html');

mkdirSync(dirname(publicDownload), { recursive: true });
copyFileSync(builtHtml, standaloneCopy);
copyFileSync(builtHtml, publicDownload);

console.log(`Copied offline single-file viewer to:\n  - ${standaloneCopy}\n  - ${publicDownload}`);
