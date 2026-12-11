import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encodeUtf8 } from '@herita/archive-core';
import {
  buildLegacyCollectionsArchive,
  buildLegacyPrototypeArchive,
  buildSampleDemoArchive,
} from '@herita/test-fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from './index.ts';

const createCaptureIo = () => {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (t: string) => {
        out += t;
      },
      stderr: (t: string) => {
        err += t;
      },
    },
    getOut: () => out,
    getErr: () => err,
  };
};

describe('@herita/cli', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const makeTempDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'herita-cli-test-'));
    tempDirs.push(dir);
    return dir;
  };

  it('generates sample ZIP, inspects, verifies, queries (short JP), and exports CSV/JSON', async () => {
    const dir = await makeTempDir();
    const zipPath = join(dir, 'demo.zip');

    // 1. sample
    const sampleCap = createCaptureIo();
    expect(await runCli(['sample', '--out', zipPath], sampleCap.io)).toBe(0);
    expect(sampleCap.getOut()).toContain('サンプルアーカイブを生成しました');

    // 2. inspect --json
    const inspectCap = createCaptureIo();
    expect(await runCli(['inspect', zipPath, '--json'], inspectCap.io)).toBe(0);
    const inspected = JSON.parse(inspectCap.getOut());
    expect(inspected.manifest.archiveId).toBe('herita-demo-2026-01');
    expect(inspected.manifest.collections).toHaveLength(3);

    // 3. verify --json
    const verifyCap = createCaptureIo();
    expect(await runCli(['verify', zipPath, '--json'], verifyCap.io)).toBe(0);
    const verified = JSON.parse(verifyCap.getOut());
    expect(verified.status).toBe('valid');

    // 4. query (2-char JP LIKE fallback + --json)
    const queryCap = createCaptureIo();
    expect(
      await runCli(
        ['query', zipPath, '--collection', 'c001', '--search', '佐藤', '--json'],
        queryCap.io
      )
    ).toBe(0);
    const queried = JSON.parse(queryCap.getOut());
    expect(queried.total).toBeGreaterThanOrEqual(1);
    expect(queried.records.some((r: { recordId?: string }) => r.recordId === '1')).toBe(true);

    // 5. export CSV to file & JSON to stdout
    const csvOutPath = join(dir, 'out.csv');
    const csvCap = createCaptureIo();
    expect(
      await runCli(
        ['export', zipPath, '--collection', '案件管理', '--format', 'csv', '--out', csvOutPath],
        csvCap.io
      )
    ).toBe(0);
    const csvText = await readFile(csvOutPath, 'utf8');
    expect(csvText.startsWith('\uFEFF')).toBe(true);
    expect(csvText).toContain('PRJ-2025-001');

    const jsonCap = createCaptureIo();
    expect(
      await runCli(['export', zipPath, '--collection', '102', '--format', 'json'], jsonCap.io)
    ).toBe(0);
    const exportedJson = JSON.parse(jsonCap.getOut());
    expect(exportedJson).toHaveLength(4);
  });

  it('exits with code 1 when verifying a tampered extracted archive directory', async () => {
    const dir = await makeTempDir();
    const built = await buildSampleDemoArchive();
    const extracted = join(dir, 'tampered');
    for (const [relPath, bytes] of built.entries.entries()) {
      const full = join(extracted, relPath);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, bytes);
    }
    await writeFile(join(extracted, 'README.md'), encodeUtf8('tampered readme'));

    const cap = createCaptureIo();
    const code = await runCli(['verify', extracted, '--json'], cap.io);
    expect(code).toBe(1);
    const report = JSON.parse(cap.getOut());
    expect(report.status).toBe('tampered');
    expect(report.mismatches.some((m: { path: string }) => m.path === 'README.md')).toBe(true);

    // records.sqlite 自体が破損していても verify --json が SHA-256 不一致を返せること
    await writeFile(
      join(extracted, 'collections/c001/records.sqlite'),
      encodeUtf8('corrupted-sqlite')
    );
    const sqliteCap = createCaptureIo();
    expect(await runCli(['verify', extracted, '--json'], sqliteCap.io)).toBe(1);
    const sqliteReport = JSON.parse(sqliteCap.getOut());
    expect(sqliteReport.status).toBe('tampered');
    expect(
      sqliteReport.mismatches.some(
        (m: { path: string }) => m.path === 'collections/c001/records.sqlite'
      )
    ).toBe(true);

    // --quiet 指定時は出力なし・終了コード 1
    const quietCap = createCaptureIo();
    expect(await runCli(['verify', extracted, '--quiet'], quietCap.io)).toBe(1);
    expect(quietCap.getOut()).toBe('');
    expect(quietCap.getErr()).toBe('');

    // サブコマンド --help は終了コード 0、不正オプションは終了コード 2
    const helpCap = createCaptureIo();
    expect(await runCli(['verify', '--help'], helpCap.io)).toBe(0);
    const badOptCap = createCaptureIo();
    expect(await runCli(['query', extracted, '--limit', '10abc'], badOptCap.io)).toBe(2);
  });

  it('inspects and migrates legacy prototype archives via CLI', async () => {
    const dir = await makeTempDir();
    const legacy = await buildLegacyPrototypeArchive();
    const legacyPath = join(dir, 'old.zip');
    const migratedPath = join(dir, 'migrated.herita.zip');
    await writeFile(legacyPath, legacy.zipBytes);

    // 旧アーカイブの inspect
    const inspectCap = createCaptureIo();
    expect(await runCli(['inspect', legacyPath], inspectCap.io)).toBe(0);
    expect(inspectCap.getOut()).toContain('旧プロトタイプ形式');

    // 同一パス出力は終了コード 2 で拒否
    const sameCap = createCaptureIo();
    expect(await runCli(['migrate', legacyPath, '--out', legacyPath], sameCap.io)).toBe(2);

    // migrate --json で新形式へ移行
    const migrateCap = createCaptureIo();
    expect(
      await runCli(['migrate', legacyPath, '--out', migratedPath, '--json'], migrateCap.io)
    ).toBe(0);
    const migratedJson = JSON.parse(migrateCap.getOut());
    expect(migratedJson.sourceFormatVariant).toBe('legacy-v1-apps');
    expect(migratedJson.outputVerification.status).toBe('valid');
    expect(migratedJson.collectionIdMap).toEqual({ a001: 'c001', a002: 'c002' });

    // 移行後の ZIP を verify & inspect して正常性を確認
    const verifyCap = createCaptureIo();
    expect(await runCli(['verify', migratedPath, '--json'], verifyCap.io)).toBe(0);
    expect(JSON.parse(verifyCap.getOut()).status).toBe('valid');

    const postInspectCap = createCaptureIo();
    expect(await runCli(['inspect', migratedPath, '--json'], postInspectCap.io)).toBe(0);
    const postInspected = JSON.parse(postInspectCap.getOut());
    expect(postInspected.formatVariant).toBe('v1');
    expect(postInspected.manifest.collections).toHaveLength(2);

    // 展開済み旧ディレクトリからの移行および --allow-tampered の挙動確認
    const legacyDir = join(dir, 'legacy-extracted');
    for (const [relPath, bytes] of legacy.entries.entries()) {
      const full = join(legacyDir, relPath);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, bytes);
    }
    const dirMigratedPath = join(dir, 'from-dir.herita.zip');
    const dirMigrateCap = createCaptureIo();
    expect(
      await runCli(['migrate', legacyDir, '--out', dirMigratedPath, '--json'], dirMigrateCap.io)
    ).toBe(0);
    expect(JSON.parse(dirMigrateCap.getOut()).outputVerification.status).toBe('valid');

    // 改ざん後は --allow-tampered なしで失敗（終了コード 1）、指定ありで成功（終了コード 0）
    await writeFile(join(legacyDir, 'README.md'), encodeUtf8('tampered'));
    const blockedCap = createCaptureIo();
    expect(
      await runCli(['migrate', legacyDir, '--out', join(dir, 'blocked.zip')], blockedCap.io)
    ).toBe(1);

    const forcedOutPath = join(dir, 'forced.herita.zip');
    const forcedCap = createCaptureIo();
    expect(
      await runCli(
        ['migrate', legacyDir, '--out', forcedOutPath, '--allow-tampered', '--json'],
        forcedCap.io
      )
    ).toBe(0);
    const forcedJson = JSON.parse(forcedCap.getOut());
    expect(forcedJson.sourceVerification.status).toBe('tampered');
    expect(forcedJson.outputVerification.status).toBe('valid');

    // 中間版 v1.0.0（data-archive@2.0.0 collections/ 形式）の inspect と migrate
    const v200 = await buildLegacyCollectionsArchive();
    const v200Path = join(dir, 'v200.zip');
    const v200MigratedPath = join(dir, 'v200-migrated.herita.zip');
    await writeFile(v200Path, v200.zipBytes);

    const v200Inspect = createCaptureIo();
    expect(await runCli(['inspect', v200Path], v200Inspect.io)).toBe(0);
    expect(v200Inspect.getOut()).toContain('旧 v1.0.0 中間形式');

    const v200Migrate = createCaptureIo();
    expect(
      await runCli(['migrate', v200Path, '--out', v200MigratedPath, '--json'], v200Migrate.io)
    ).toBe(0);
    const v200MigrateJson = JSON.parse(v200Migrate.getOut());
    expect(v200MigrateJson.sourceFormatVariant).toBe('legacy-v1-collections');
    expect(v200MigrateJson.outputVerification.status).toBe('valid');
  });

  it('refuses to overwrite input ZIP or files inside an extracted archive directory', async () => {
    const dir = await makeTempDir();
    const built = await buildSampleDemoArchive();
    const zipPath = join(dir, 'input.herita.zip');
    await writeFile(zipPath, built.zipBytes);
    const zipLink = join(dir, 'input-link.herita.zip');
    await symlink(zipPath, zipLink);

    // export が入力 ZIP 自体への上書き（直接・シンボリックリンク経由）を終了コード 2 で拒否すること
    const sameZipCap = createCaptureIo();
    expect(
      await runCli(['export', zipPath, '--format', 'json', '--out', zipPath], sameZipCap.io)
    ).toBe(2);
    const linkZipCap = createCaptureIo();
    expect(
      await runCli(['export', zipPath, '--format', 'json', '--out', zipLink], linkZipCap.io)
    ).toBe(2);
    expect(await readFile(zipPath)).toEqual(Buffer.from(built.zipBytes));

    // 展開形式アーカイブ内の既存ファイル・新規ファイル・シンボリックリンク経由の書き込みも拒否すること
    const extracted = join(dir, 'extracted');
    for (const [relPath, bytes] of built.entries.entries()) {
      const full = join(extracted, relPath);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, bytes);
    }
    const dirLink = join(dir, 'extracted-link');
    await symlink(extracted, dirLink);
    const danglingSubLink = join(dir, 'dangling-sub-link');
    await symlink(join(extracted, 'nonexistent-sub'), danglingSubLink);
    const manifestHardLink = join(dir, 'manifest-hardlink.json');
    await link(join(extracted, 'manifest.json'), manifestHardLink);

    for (const badOut of [
      extracted,
      join(extracted, 'manifest.json'),
      join(extracted, 'exported.json'),
      join(extracted, 'collections/c001/new.csv'),
      join(dirLink, 'exported.json'),
      join(danglingSubLink, 'exported.json'),
      manifestHardLink,
    ]) {
      const cap = createCaptureIo();
      expect(await runCli(['export', extracted, '--format', 'json', '--out', badOut], cap.io)).toBe(
        2
      );
    }

    // migrate でも展開アーカイブ内部への出力を拒否すること
    const badMigrateCap = createCaptureIo();
    expect(
      await runCli(
        ['migrate', extracted, '--out', join(extracted, 'migrated.herita.zip')],
        badMigrateCap.io
      )
    ).toBe(2);

    // 入力展開アーカイブが無傷（valid）のままであること
    const verifyCap = createCaptureIo();
    expect(await runCli(['verify', extracted, '--json'], verifyCap.io)).toBe(0);
    expect(JSON.parse(verifyCap.getOut()).status).toBe('valid');

    // 必須ファイルを実体と checksums.json の両方から削除すると verify が終了コード 1 を返すこと
    const checksumsPath = join(extracted, 'checksums.json');
    const checksums = JSON.parse(await readFile(checksumsPath, 'utf8')) as {
      formatVersion: string;
      algorithm: 'sha256';
      entries: Record<string, { sha256: string; bytes: number }>;
    };
    await rm(join(extracted, 'collections/c001/records.sqlite'));
    delete checksums.entries['collections/c001/records.sqlite'];
    await writeFile(checksumsPath, JSON.stringify(checksums, null, 2), 'utf8');

    const missingReqCap = createCaptureIo();
    expect(await runCli(['verify', extracted, '--json'], missingReqCap.io)).toBe(1);
    const missingReport = JSON.parse(missingReqCap.getOut());
    expect(missingReport.status).toBe('tampered');
    expect(missingReport.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'collections/c001/records.sqlite',
          reason: 'missing_file',
        }),
      ])
    );

    // --out '' は黙って標準出力へ落とさず終了コード 2 で拒否すること
    const emptyOutCap = createCaptureIo();
    expect(await runCli(['export', zipPath, '--out', ''], emptyOutCap.io)).toBe(2);

    // export CSV 既定の数式サニタイズ vs --raw-csv、および ANSI/OSC 制御文字サニタイズ（stdout/stderr）と inspect --json の warnings
    const formulaDir = join(dir, 'formula-archive');
    const { buildArchiveBundle } = await import('@herita/archive-core');
    const { ARCHIVE_FORMAT_VERSION } = await import('@herita/archive-format');
    const formulaBuilt = await buildArchiveBundle({
      archiveId: 'herita-cli-sec',
      generator: { name: 'test', version: '1.1.0' },
      source: {
        system: 'generic',
        sourceSystemId: 'example',
        origin: 'https://example.invalid',
        namespace: null,
        executedBy: { id: 'u1', name: 'Tester' },
      },
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: 'col1',
          name: '危険\x1b]52;c;evil\x07コレクション',
          accessScope: 'scoped',
          includeAttachments: false,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'generic',
            sourceSystemId: 'example',
            sourceCollectionId: 'col1',
            namespace: null,
            name: '危険\x1b]52;c;evil\x07コレクション',
            revision: '1',
            fields: [{ code: 'formula', label: '=HEADER', type: 'text' }],
          },
          records: [{ recordId: '1', fields: { formula: '=CMD()' } }],
        },
      ],
      relations: [],
    });
    for (const [relPath, bytes] of formulaBuilt.entries.entries()) {
      const full = join(formulaDir, relPath);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, bytes);
    }
    // 破損した任意 layout.json を配置して inspect --json に warnings が出ることを確認
    await writeFile(join(formulaDir, 'collections/c001/layout.json'), '{broken-json', 'utf8');

    const safeCsvCap = createCaptureIo();
    expect(await runCli(['export', formulaDir, '--format', 'csv', '--no-bom'], safeCsvCap.io)).toBe(
      0
    );
    expect(safeCsvCap.getOut()).toContain("'=HEADER");
    expect(safeCsvCap.getOut()).toContain("'=CMD()");
    // stderr 警告内の OSC シーケンスも除去されること
    expect(safeCsvCap.getErr()).not.toContain('\x1b');
    expect(safeCsvCap.getErr()).not.toContain('\x07');

    const rawCsvCap = createCaptureIo();
    expect(
      await runCli(['export', formulaDir, '--format', 'csv', '--no-bom', '--raw-csv'], rawCsvCap.io)
    ).toBe(0);
    expect(rawCsvCap.getOut()).toContain('=HEADER');
    expect(rawCsvCap.getOut()).toContain('=CMD()');
    expect(rawCsvCap.getOut()).not.toContain("'=CMD()");

    const inspectJsonCap = createCaptureIo();
    expect(await runCli(['inspect', formulaDir, '--json'], inspectJsonCap.io)).toBe(0);
    const inspected = JSON.parse(inspectJsonCap.getOut()) as { warnings?: string[] };
    expect(Array.isArray(inspected.warnings)).toBe(true);
    expect(inspected.warnings!.some((w) => w.includes('layout.json'))).toBe(true);
  });
});
