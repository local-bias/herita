import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARCHIVE_FORMAT_VERSION,
  getArchiveJsonSchemas,
  getStrictArchiveJsonSchemas,
} from '../src/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(__dirname, '../../../docs/schemas/v1');
const strictOutDir = resolve(outDir, 'strict');
mkdirSync(outDir, { recursive: true });
mkdirSync(strictOutDir, { recursive: true });

const schemas = getArchiveJsonSchemas();
const strictSchemas = getStrictArchiveJsonSchemas();

const entries = ['manifest', 'relations', 'schema', 'layout', 'views', 'checksums'] as const;

for (const key of entries) {
  const fileName = `${key}.schema.json`;
  const payload = {
    $id: `https://herita.dev/schemas/v1/${fileName}`,
    title: `herita ${key} (format v${ARCHIVE_FORMAT_VERSION})`,
    ...schemas[key],
  };
  const outPath = resolve(outDir, fileName);
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Emitted ${outPath}`);

  const strictPayload = {
    $id: `https://herita.dev/schemas/v1/strict/${fileName}`,
    title: `herita ${key} strict writer schema (format v${ARCHIVE_FORMAT_VERSION})`,
    ...strictSchemas[key],
  };
  const strictPath = resolve(strictOutDir, fileName);
  writeFileSync(strictPath, `${JSON.stringify(strictPayload, null, 2)}\n`, 'utf8');
  console.log(`Emitted ${strictPath}`);
}
