import {
  encodeUtf8,
  MemoryArchiveSource,
  openArchive,
  ZipArchiveSource,
} from '@herita/archive-core';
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
      expect(archives[0]?.archiveId).toBe('herita-demo-2026-01');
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
        uri: 'herita://archive/herita-demo-2026-01/manifest',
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
});
