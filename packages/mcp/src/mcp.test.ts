import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildArchiveBundle,
  encodeUtf8,
  MemoryArchiveSource,
  openArchive,
  ZipArchiveSource,
} from '@herita/archive-core';
import { ARCHIVE_FORMAT_VERSION } from '@herita/archive-format';
import { buildPartialScopeArchive, buildSampleDemoArchive } from '@herita/test-fixtures';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import {
  ArchiveRegistry,
  createHeritaMcpServer,
  decodeSafeUtf8Slice,
  isSafePlainTextAttachment,
} from './index.ts';

const parseToolJson = (result: Record<string, unknown>): Record<string, unknown> => {
  const arr = Array.isArray(result.content) ? result.content : [];
  const first = arr[0] as { type?: string; text?: string } | undefined;
  expect(first?.type).toBe('text');
  return JSON.parse(first?.text ?? '{}') as Record<string, unknown>;
};

describe('@herita/mcp text attachment guards', () => {
  it('enforces strict extension/MIME allowlist and UTF-8 boundary safe truncation', () => {
    expect(isSafePlainTextAttachment('memo.txt', 'text/plain')).toBe(true);
    expect(isSafePlainTextAttachment('data.tsv', 'text/tab-separated-values')).toBe(true);
    expect(isSafePlainTextAttachment('README', 'text/plain')).toBe(true);
    expect(isSafePlainTextAttachment('evil.html', 'text/plain')).toBe(false);
    expect(isSafePlainTextAttachment('evil.html ', 'text/plain')).toBe(false);
    expect(isSafePlainTextAttachment('vector.svg.', 'text/plain')).toBe(false);
    expect(isSafePlainTextAttachment('image.png', 'text/plain')).toBe(false);
    expect(isSafePlainTextAttachment('app.exe', 'text/plain')).toBe(false);

    const jpBytes = encodeUtf8('あいうえお');
    const sliced = decodeSafeUtf8Slice(jpBytes, 7);
    expect(sliced.truncated).toBe(true);
    expect(sliced.text).toBe('あい');

    expect(() => decodeSafeUtf8Slice(new Uint8Array([0x41, 0x00, 0x42]), 100)).toThrow(/NUL/);
  });
});

describe('@herita/mcp read-only server (protocol e2e)', () => {
  it('exposes read-only tools & resources, queries records, resolves relations, and safely gates attachments', async () => {
    const built = await buildSampleDemoArchive();
    const opened = await openArchive(
      await ZipArchiveSource.fromBytes(built.zipBytes, 'herita-demo.zip')
    );

    const registry = new ArchiveRegistry();
    registry.mount(opened, '/virtual/herita-demo.zip');

    const server = createHeritaMcpServer(registry);
    const client = new Client({ name: 'herita-mcp-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const toolsList = await client.listTools();
      expect(toolsList.tools.map((t) => t.name).sort()).toEqual([
        'get_archive_overview',
        'get_collection_schema',
        'get_record',
        'list_archives',
        'read_text_attachment',
        'search_records',
      ]);
      for (const tool of toolsList.tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
      }

      const listRes = parseToolJson(
        await client.callTool({ name: 'list_archives', arguments: {} })
      );
      const archives = listRes.archives as Array<{
        archiveId: string;
        collections: unknown[];
        startupVerification: { signaturePathCount: number };
      }>;
      expect(archives).toHaveLength(1);
      expect(archives[0]?.archiveId).toBe('herita-demo');
      expect(archives[0]?.collections).toHaveLength(3);
      expect(archives[0]?.startupVerification.signaturePathCount).toBe(0);

      const overview = parseToolJson(
        await client.callTool({
          name: 'get_archive_overview',
          arguments: { verifyAll: true },
        })
      );
      const verification = overview.verification as { scope: string; status: string };
      expect(verification.scope).toBe('full');
      expect(verification.status).toBe('valid');

      const schemaRes = parseToolJson(
        await client.callTool({
          name: 'get_collection_schema',
          arguments: { collection: '案件管理' },
        })
      );
      expect((schemaRes.schema as { archiveCollectionId: string }).archiveCollectionId).toBe(
        'c001'
      );

      const searchRes = parseToolJson(
        await client.callTool({
          name: 'search_records',
          arguments: {
            collection: 'c001',
            search: '佐藤',
            filters: [{ fieldCode: 'budget', operator: 'gte', value: '1000000' }],
          },
        })
      );
      expect(searchRes.total).toBe(1);
      const recs = searchRes.records as Array<{ recordId: string }>;
      expect(recs[0]?.recordId).toBe('1');

      const missingVal = await client.callTool({
        name: 'search_records',
        arguments: {
          collection: 'c001',
          filters: [{ fieldCode: 'budget', operator: 'gte' }],
        },
      });
      expect(missingVal.isError).toBe(true);

      const detail = parseToolJson(
        await client.callTool({
          name: 'get_record',
          arguments: { collection: 'c001', recordId: '1' },
        })
      );
      expect(detail.warnings).toEqual([]);
      const references = detail.references as Array<{
        fieldCode: string;
        status: string;
        copiedValueDiffers: boolean;
      }>;
      const custLookup = references.find((l) => l.fieldCode === 'customer_code');
      expect(custLookup?.status).toBe('resolved');
      expect(custLookup?.copiedValueDiffers).toBe(true);

      const relRecs = detail.relatedRecords as Array<{
        fieldCode: string;
        status: string;
        totalMatched: number;
        reason: string | null;
      }>;
      expect(relRecs.find((r) => r.fieldCode === 'quotes')?.totalMatched).toBe(2);
      const dynamicRel = relRecs.find((r) => r.fieldCode === 'recent_quotes_dynamic');
      expect(dynamicRel?.status).toBe('unsupported');
      expect(dynamicRel?.reason).toContain('TODAY()');
      expect(relRecs.find((r) => r.fieldCode === 'external_invoices')?.status).toBe('not_included');

      const attachments = detail.attachments as Array<{
        attachmentId: string;
        originalName: string;
        readableAsPlainText: boolean;
      }>;
      const txtAtt = attachments.find((a) => a.originalName === '案件メモ.txt')!;
      const htmlAtt = attachments.find((a) => a.originalName === 'export_report.html')!;
      const pngAtt = attachments.find((a) => a.originalName === '構成図サムネイル.png')!;

      expect(txtAtt.readableAsPlainText).toBe(true);
      expect(htmlAtt.readableAsPlainText).toBe(false);
      expect(pngAtt.readableAsPlainText).toBe(false);

      const txtRead = parseToolJson(
        await client.callTool({
          name: 'read_text_attachment',
          arguments: { collection: 'c001', recordId: '1', attachmentId: txtAtt.attachmentId },
        })
      );
      expect(txtRead.verified).toBe(true);
      expect(String(txtRead.content)).toContain('基幹システム刷新');

      const htmlRead = await client.callTool({
        name: 'read_text_attachment',
        arguments: { collection: 'c001', recordId: '1', attachmentId: htmlAtt.attachmentId },
      });
      expect(htmlRead.isError).toBe(true);

      const pngRead = await client.callTool({
        name: 'read_text_attachment',
        arguments: { collection: 'c001', recordId: '1', attachmentId: pngAtt.attachmentId },
      });
      expect(pngRead.isError).toBe(true);

      const resources = await client.listResources();
      expect(resources.resources.some((r) => r.uri === 'herita://archives')).toBe(true);

      const manifestRes = await client.readResource({
        uri: 'herita://archive/herita-demo/manifest',
      });
      const firstContent = manifestRes.contents[0] as { text?: string };
      expect(JSON.parse(firstContent.text ?? '{}').archiveId).toBe('herita-demo-2026-01');
    } finally {
      await client.close();
      await server.close();
      await registry.closeAll();
    }
  });

  it('rejects tampered text attachments, warns on partial collections, and handles multi-archive duplicate IDs', async () => {
    const builtDemo = await buildSampleDemoArchive();
    const tamperedEntries: Record<string, Uint8Array> = {};
    for (const [k, v] of builtDemo.entries.entries()) {
      tamperedEntries[k] = new Uint8Array(v);
    }
    const txtPath = [...builtDemo.entries.keys()].find((k) => k.endsWith('案件メモ.txt'))!;
    tamperedEntries[txtPath] = encodeUtf8('tampered text content');

    const tamperedArchive = await openArchive(new MemoryArchiveSource(tamperedEntries));
    const dupArchive = await openArchive(
      await ZipArchiveSource.fromBytes(builtDemo.zipBytes, 'copy2.zip')
    );
    const partialBuilt = await buildPartialScopeArchive();
    const partialArchive = await openArchive(
      await ZipArchiveSource.fromBytes(partialBuilt.zipBytes, 'partial.zip')
    );

    const registry = new ArchiveRegistry();
    const m1 = registry.mount(tamperedArchive);
    const m2 = registry.mount(dupArchive);
    const m3 = registry.mount(partialArchive);
    expect(m1.mountId).toBe('herita-demo-2026-01');
    expect(m2.mountId).toBe('herita-demo-2026-01#2');

    const server = createHeritaMcpServer(registry);
    const client = new Client({ name: 'herita-mcp-sec-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const omitRes = await client.callTool({
        name: 'search_records',
        arguments: { collection: 'c001' },
      });
      expect(omitRes.isError).toBe(true);

      const detail = parseToolJson(
        await client.callTool({
          name: 'get_record',
          arguments: { archiveId: m1.mountId, collection: 'c001', recordId: '1' },
        })
      );
      const txtAtt = (
        detail.attachments as Array<{ attachmentId: string; originalName: string }>
      ).find((a) => a.originalName === '案件メモ.txt')!;
      const badRead = await client.callTool({
        name: 'read_text_attachment',
        arguments: {
          archiveId: m1.mountId,
          collection: 'c001',
          recordId: '1',
          attachmentId: txtAtt.attachmentId,
        },
      });
      expect(badRead.isError).toBe(true);

      const partialSearch = parseToolJson(
        await client.callTool({
          name: 'search_records',
          arguments: { archiveId: m3.mountId, collection: 'c002' },
        })
      );
      expect((partialSearch.warnings as string[]).length).toBeGreaterThan(0);
    } finally {
      await client.close();
      await server.close();
      await registry.closeAll();
    }
  });

  it('rejects tampered archives by default in fromPaths, rejects unknown query fields, marks untrusted data, and strips pathological HTML linearly', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'herita-mcp-test-'));
    try {
      const builtDemo = await buildSampleDemoArchive();
      const validPath = join(tmpDir, 'valid.zip');
      await writeFile(validPath, builtDemo.zipBytes);

      // 同一パスの二重マウントを拒否し、エラーにパスを含むこと
      await expect(ArchiveRegistry.fromPaths([validPath, validPath])).rejects.toThrow(/重複指定/);

      // 起動時チェックサム不一致アーカイブを既定で拒否し、allowTampered: true で許可すること
      const tamperedDir = join(tmpDir, 'tampered-dir');
      const { mkdir } = await import('node:fs/promises');
      const { dirname } = await import('node:path');
      for (const [relPath, bytes] of builtDemo.entries.entries()) {
        const full = join(tamperedDir, relPath);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, relPath === 'README.md' ? encodeUtf8('tampered-readme') : bytes);
      }
      await expect(ArchiveRegistry.fromPaths([tamperedDir])).rejects.toThrow(tamperedDir);
      const forcedRegistry = await ArchiveRegistry.fromPaths([tamperedDir], {
        allowTampered: true,
      });
      await forcedRegistry.closeAll();

      // 大量の未閉鎖 `<` を含む rich_text を線形時間で処理でき、未知フィールド指定が isError + 候補一覧を返すこと
      const pathologicalBuilt = await buildArchiveBundle({
        archiveId: 'herita-mcp-redos',
        generator: { name: 'test', version: '1.1.0' },
        createdAt: '2026-06-01T10:00:00.000Z',
        source: {
          system: 'generic',
          sourceSystemId: 'example',
          origin: 'https://example.invalid',
          namespace: null,
          executedBy: { id: 'u1', name: 'Tester' },
        },
        rootArchiveCollectionId: 'c001',
        collections: [
          {
            archiveCollectionId: 'c001',
            sourceCollectionId: 'col1',
            name: 'Notes',
            isRoot: true,
            accessScope: 'full',
            includeAttachments: false,
            normalizedSchema: {
              formatVersion: ARCHIVE_FORMAT_VERSION,
              archiveCollectionId: 'c001',
              sourceSystem: 'generic',
              sourceSystemId: 'example',
              sourceCollectionId: 'col1',
              namespace: null,
              name: 'Notes',
              revision: '1',
              fields: [{ code: 'html_note', label: 'Note', type: 'rich_text' }],
            },
            records: [{ recordId: '1', fields: { html_note: '<'.repeat(100_000) } }],
          },
        ],
        relations: [],
      });

      const opened = await openArchive(
        new MemoryArchiveSource(Object.fromEntries(pathologicalBuilt.entries.entries()))
      );
      const registry = new ArchiveRegistry();
      registry.mount(opened, join(tmpDir, 'notes.zip'));
      const server = createHeritaMcpServer(registry);
      const client = new Client({ name: 'herita-mcp-hardening-test', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      try {
        const start = performance.now();
        const searchRes = parseToolJson(
          await client.callTool({ name: 'search_records', arguments: { collection: 'c001' } })
        );
        expect(performance.now() - start).toBeLessThan(1_000);
        expect(searchRes.dataTrust).toBe('untrusted_archive_data');

        const badFilter = await client.callTool({
          name: 'search_records',
          arguments: {
            collection: 'c001',
            filters: [{ fieldCode: 'no_such_field', operator: 'eq', value: 'x' }],
          },
        });
        expect(badFilter.isError).toBe(true);
        const badFilterJson = parseToolJson(badFilter);
        expect(badFilterJson.availableFields).toContain('html_note');

        const badSort = await client.callTool({
          name: 'search_records',
          arguments: { collection: 'c001', sortField: 'no_such_sort' },
        });
        expect(badSort.isError).toBe(true);

        // 256 KiB を超える巨大 1 レコード応答がサイズ上限内に収まり、records を 0 件に潰さず文字列切り詰めで救済すること
        const largeRecBuilt = await buildArchiveBundle({
          archiveId: 'herita-mcp-huge',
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
              name: 'Huge',
              accessScope: 'full',
              includeAttachments: false,
              normalizedSchema: {
                formatVersion: ARCHIVE_FORMAT_VERSION,
                archiveCollectionId: 'c001',
                sourceSystem: 'generic',
                sourceSystemId: 'example',
                sourceCollectionId: 'col1',
                namespace: null,
                name: 'Huge',
                revision: '1',
                fields: [{ code: 'big_text', label: 'Big', type: 'text' }],
              },
              records: [{ recordId: '1', fields: { big_text: 'A'.repeat(350_000) } }],
            },
          ],
          relations: [],
        });
        const hugeOpened = await openArchive(
          new MemoryArchiveSource(Object.fromEntries(largeRecBuilt.entries.entries()))
        );
        const hugeRegistry = new ArchiveRegistry();
        // '.' パス指定でも mountId が '.' にならず安全な識別子に解決されること
        const dotMount = hugeRegistry.mount(hugeOpened, '.');
        expect(dotMount.mountId).not.toBe('.');
        expect(dotMount.mountId).not.toBe('..');

        const hugeServer = createHeritaMcpServer(hugeRegistry);
        const hugeClient = new Client({ name: 'herita-mcp-huge-test', version: '1.0.0' });
        const [hugeCt, hugeSt] = InMemoryTransport.createLinkedPair();
        await Promise.all([hugeServer.connect(hugeSt), hugeClient.connect(hugeCt)]);
        try {
          const rawHugeRes = await hugeClient.callTool({
            name: 'search_records',
            arguments: { collection: 'c001', limit: 1 },
          });
          const rawText = (rawHugeRes.content as Array<{ text: string }>)[0]!.text;
          expect(new TextEncoder().encode(rawText).byteLength).toBeLessThanOrEqual(256 * 1024);
          const parsedHuge = JSON.parse(rawText) as {
            truncated?: boolean;
            records?: Array<{ recordId: string }>;
          };
          expect(parsedHuge.truncated).toBe(true);
          expect(parsedHuge.records).toHaveLength(1);
          expect(parsedHuge.records![0]!.recordId).toBe('1');
        } finally {
          await hugeClient.close();
          await hugeServer.close();
          await hugeRegistry.closeAll();
        }
      } finally {
        await client.close();
        await server.close();
        await registry.closeAll();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
