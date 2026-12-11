import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ARCHIVE_FORMAT_VERSION } from '@herita/archive-format';
import { afterEach, describe, expect, it } from 'vitest';
import { buildArchiveBundle, encodeUtf8 } from './index.ts';
import {
  NodeDirectoryArchiveSource,
  NodeZipFileArchiveSource,
  openArchiveFromPath,
} from './node.ts';

describe('@herita/archive-core/node', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const makeTempDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'herita-node-test-'));
    tempDirs.push(dir);
    return dir;
  };

  const buildMiniArchive = () =>
    buildArchiveBundle({
      archiveId: 'arc-node-001',
      createdAt: '2026-12-08T00:00:00.000Z',
      timezone: 'Asia/Tokyo',
      generator: { name: 'herita-test', version: '1.0.0' },
      source: {
        system: 'airtable',
        sourceSystemId: 'base-node-test',
        origin: 'https://airtable.com/base-node-test',
        namespace: null,
        executedBy: { id: 'usr1', name: '管理者', code: 'admin' },
      },
      rootArchiveCollectionId: 'c001',
      relations: [],
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: 'tbl1',
          name: 'テスト案件',
          isRoot: true,
          accessScope: 'full',
          includeAttachments: true,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'airtable',
            sourceCollectionId: 'tbl1',
            namespace: null,
            name: 'テスト案件',
            revision: '1',
            fields: [
              { code: 'title', label: '件名', type: 'text' },
              { code: 'files', label: '添付', type: 'file' },
            ],
          },
          sourceSchema: { fields: [] },
          records: [
            {
              recordId: '1',
              fields: {
                title: '佐藤案件',
                files: [
                  {
                    sourceFileId: 'file-1',
                    name: 'memo.txt',
                    mimeType: 'text/plain',
                    sizeBytes: 5,
                  },
                ],
              },
            },
          ],
          downloadAttachment: async () => encodeUtf8('hello'),
        },
      ],
    });

  it('opens and verifies both ZIP file and extracted directory on disk', async () => {
    const dir = await makeTempDir();
    const built = await buildMiniArchive();

    const zipPath = join(dir, 'sample.zip');
    await writeFile(zipPath, built.zipBytes);

    const zipArchive = await openArchiveFromPath(zipPath);
    try {
      expect(zipArchive.source).toBeInstanceOf(NodeZipFileArchiveSource);
      expect(zipArchive.startupVerification.status).toBe('valid');
      expect((await zipArchive.verifyAllEntries()).status).toBe('valid');
      const found = zipArchive.getRootCollection()!.reader.queryRecords({ search: '佐藤' });
      expect(found.total).toBe(1);
    } finally {
      await zipArchive.closeAsync();
    }

    const extractedRoot = join(dir, 'extracted');
    for (const [relPath, bytes] of built.entries.entries()) {
      const fullPath = join(extractedRoot, 'wrapped-folder', relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, bytes);
    }

    const dirArchive = await openArchiveFromPath(extractedRoot);
    try {
      expect(dirArchive.source).toBeInstanceOf(NodeDirectoryArchiveSource);
      expect(dirArchive.startupVerification.status).toBe('valid');
      expect((await dirArchive.verifyAllEntries()).status).toBe('valid');
    } finally {
      await dirArchive.closeAsync();
    }

    // 最上位がシンボリックリンクのディレクトリも実体パスへ解決して開けること
    const dirSymlink = join(dir, 'extracted-symlink');
    await symlink(extractedRoot, dirSymlink);
    const symlinkArchive = await openArchiveFromPath(dirSymlink);
    try {
      expect(symlinkArchive.source).toBeInstanceOf(NodeDirectoryArchiveSource);
      expect(symlinkArchive.startupVerification.status).toBe('valid');
    } finally {
      await symlinkArchive.closeAsync();
    }
  });

  it('rejects symlinks (root and nested) inside an extracted archive directory', async () => {
    const dir = await makeTempDir();
    const secretFile = join(dir, 'outside.txt');
    await writeFile(secretFile, 'secret');

    const archiveDir = join(dir, 'bad-archive');
    await mkdir(join(archiveDir, 'collections', 'c001', 'attachments'), { recursive: true });
    await symlink(
      secretFile,
      join(archiveDir, 'collections', 'c001', 'attachments', 'att000001_evil.txt')
    );

    await expect(NodeDirectoryArchiveSource.open(archiveDir)).rejects.toThrow(/Symbolic links/);
  });
});
