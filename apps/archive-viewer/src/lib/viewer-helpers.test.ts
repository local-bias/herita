import {
  ArchiveIntegrityError,
  encodeUtf8,
  MemoryArchiveSource,
  openArchive,
  type StoredRecord,
  ZipArchiveSource,
} from '@herita/archive-core';
import { ARCHIVE_FORMAT_VERSION, type NormalizedField } from '@herita/archive-format';
import { buildLegacyCollectionsArchive, buildLegacyPrototypeArchive } from '@herita/test-fixtures';
import { describe, expect, it } from 'vitest';
import {
  buildMigratedZipFileName,
  estimateArchiveMigrationSizeBytes,
  formatBrowserMigrationError,
  migrateOpenedArchiveInBrowser,
} from './archive-migration.ts';
import {
  classifyAttachmentPreview,
  readAttachmentCached,
  verifyAttachmentMagicBytes,
} from './attachment-safety.ts';
import {
  buildDetailLayoutSections,
  formatDateTime,
  formatFieldPreviewText,
  getRecordDisplayKey,
  getRecordSummaryTitle,
  resolveDefaultListColumns,
} from './field-format.ts';
import { isSafeHref, sanitizeDomNode } from './html-sanitizer.ts';
import { renderMarkdownToSafeHtml } from './markdown-renderer.ts';
import { buildDocumentTitle, MESSAGES } from './messages.ts';

describe('archive-viewer safety and layout helpers', () => {
  it('classifies attachment preview kinds safely and blocks HTML/SVG/executables', () => {
    expect(classifyAttachmentPreview('photo.png', 'image/png')).toBe('image');
    expect(classifyAttachmentPreview('memo.txt', 'text/plain')).toBe('text');
    expect(classifyAttachmentPreview('invoice.pdf', 'application/pdf')).toBe('pdf');
    expect(classifyAttachmentPreview('report.html', 'text/html')).toBe('download-only');
    expect(classifyAttachmentPreview('vector.svg', 'image/svg+xml')).toBe('download-only');
    expect(classifyAttachmentPreview('script.html', 'text/plain')).toBe('download-only');
    expect(
      classifyAttachmentPreview(
        'sheet.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      )
    ).toBe('download-only');
  });

  it('validates safe URL protocols for rich_text links', () => {
    expect(isSafeHref('https://example.com/a')).toBe(true);
    expect(isSafeHref('http://example.com')).toBe(true);
    expect(isSafeHref('mailto:test@example.com')).toBe(true);
    expect(isSafeHref('javascript:alert(1)')).toBe(false);
    expect(isSafeHref('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeHref('/relative/path')).toBe(false);
  });

  it('resolves default columns from normalized views.json and preserves unplaced fields in layout', () => {
    const fields: NormalizedField[] = [
      { code: 'code', label: 'コード', type: 'text' },
      { code: 'name', label: '名称', type: 'text' },
      { code: 'extra', label: '補足', type: 'text' },
    ];
    const cols = resolveDefaultListColumns(fields, {
      formatVersion: ARCHIVE_FORMAT_VERSION,
      archiveCollectionId: 'c001',
      views: [{ id: 'v1', name: '一覧', kind: 'list', isDefault: true, fields: ['name', 'code'] }],
    });
    expect(cols).toEqual(['name', 'code']);

    const sections = buildDetailLayoutSections(fields, {
      formatVersion: ARCHIVE_FORMAT_VERSION,
      archiveCollectionId: 'c001',
      sections: [{ kind: 'row', fieldCodes: ['code'] }],
    });
    const allPlaced = sections.flatMap((s) =>
      s.kind === 'row' ? s.fieldCodes : s.kind === 'subtable' ? [s.fieldCode] : []
    );
    expect(allPlaced).toEqual(['code', 'name', 'extra']);
  });

  it('preserves high-precision numbers and formats select option labels and booleans', () => {
    const numField: NormalizedField = { code: 'n', label: '数値', type: 'number' };
    expect(formatFieldPreviewText('12345678901234567890.12345', numField)).toBe(
      '12345678901234567890.12345'
    );
    expect(formatFieldPreviewText('4800000', numField)).toBe('4,800,000');

    const selectField: NormalizedField = {
      code: 's',
      label: '状態',
      type: 'single_select',
      options: [{ value: 'won', label: '受注確定' }],
    };
    expect(formatFieldPreviewText('won', selectField)).toBe('受注確定');
    expect(formatFieldPreviewText(true, { code: 'b', label: '有効', type: 'boolean' })).toBe(
      'true'
    );
  });

  it('verifies magic bytes for PNG and PDF and rejects spoofed HTML payloads', () => {
    const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const validPdf = new TextEncoder().encode('%PDF-1.4\n');
    const spoofedHtml = new TextEncoder().encode('<html><script>alert(1)</script></html>');

    expect(verifyAttachmentMagicBytes('image', validPng)).toBe(true);
    expect(verifyAttachmentMagicBytes('pdf', validPdf)).toBe(true);
    expect(verifyAttachmentMagicBytes('image', spoofedHtml)).toBe(false);
    expect(verifyAttachmentMagicBytes('pdf', spoofedHtml)).toBe(false);
  });

  it('builds descriptive SPA document titles for each viewer state', () => {
    expect(buildDocumentTitle({ kind: 'launcher' })).toBe(MESSAGES.defaultTitle);
    expect(buildDocumentTitle({ kind: 'overview', archiveLabel: 'demo.zip' })).toBe(
      '概要・検証 — demo.zip | herita'
    );
    expect(buildDocumentTitle({ kind: 'list', collectionName: '案件管理' })).toBe(
      '案件管理 | herita'
    );
    expect(buildDocumentTitle({ kind: 'detail', collectionName: '案件管理', recordId: '42' })).toBe(
      'レコード #42 — 案件管理 | herita'
    );
  });

  it('formats new canonical types and resolves title / display key from schema hints', () => {
    expect(
      formatFieldPreviewText('1234567', {
        code: 'p',
        label: 'P',
        type: 'currency',
        currencyCode: 'JPY',
      })
    ).toBe('1,234,567 JPY');
    expect(
      formatFieldPreviewText(
        '2500.50',
        {
          code: 'Amount',
          label: '金額',
          type: 'currency',
          currencyCode: 'JPY',
          currencyFieldCode: 'CurrencyIsoCode',
        },
        { recordFields: { CurrencyIsoCode: 'USD' } }
      )
    ).toBe('2,500.50 USD');
    expect(
      formatFieldPreviewText(
        1000,
        {
          code: 'line_amount',
          label: '明細金額',
          type: 'currency',
          currencyFieldCode: 'line_currency',
        },
        {
          recordFields: { line_currency: 'USD' },
          subtableRowFields: { line_currency: 'EUR' },
        }
      )
    ).toBe('1,000 EUR');
    // manifest.timezone / locale に応じて日時および datetime 型フィールドを整形し、不正指定でも例外を投げない
    const utcStr = formatDateTime('2026-01-01T00:30:00Z', { timezone: 'UTC', locale: 'ja-JP' });
    const tokyoStr = formatDateTime('2026-01-01T00:30:00Z', {
      timezone: 'Asia/Tokyo',
      locale: 'ja-JP',
    });
    expect(utcStr).toContain('00:30');
    expect(tokyoStr).toContain('09:30');
    expect(
      formatFieldPreviewText(
        '2026-01-01T00:30:00Z',
        { code: 'happened_at', label: '発生日時', type: 'datetime' },
        { timezone: 'Asia/Tokyo', locale: 'ja-JP' }
      )
    ).toContain('09:30');
    // 暦日（date）はタイムゾーン変換しない
    expect(
      formatFieldPreviewText(
        '2026-01-01',
        { code: 'due_date', label: '期限', type: 'date' },
        { timezone: 'Asia/Tokyo', locale: 'ja-JP' }
      )
    ).toBe('2026-01-01');
    // 規定外の日時文字列は原文維持
    expect(
      formatFieldPreviewText(
        '2026/01/01 10:00',
        { code: 'happened_at', label: '発生日時', type: 'datetime' },
        { timezone: 'Asia/Tokyo', locale: 'ja-JP' }
      )
    ).toBe('2026/01/01 10:00');
    expect(
      formatDateTime('2026-01-01T00:30:00Z', { timezone: 'Invalid/Zone', locale: 'not_a_locale' })
    ).not.toBe('—');
    expect(formatFieldPreviewText(50, { code: 'r', label: 'R', type: 'percent' })).toBe('50%');
    expect(formatFieldPreviewText(3725, { code: 'd', label: 'D', type: 'duration' })).toBe(
      '1:02:05'
    );
    expect(formatFieldPreviewText(59.6, { code: 'd', label: 'D', type: 'duration' })).toBe(
      '0:01:00'
    );
    expect(formatFieldPreviewText(4, { code: 's', label: 'S', type: 'rating', ratingMax: 5 })).toBe(
      '4 / 5'
    );
    expect(
      formatFieldPreviewText(
        { postalCode: '100-0001', region: '東京都', city: '千代田区' },
        { code: 'a', label: 'A', type: 'address' }
      )
    ).toBe('100-0001 東京都 千代田区');
    expect(
      formatFieldPreviewText({ lat: 35.68, lng: 139.76 }, { code: 'g', label: 'G', type: 'geo' })
    ).toBe('35.68, 139.76');
    // v1.1.0 date_range / datetime_range / 参照エッジメタ
    expect(
      formatFieldPreviewText(
        { start: '2026-04-01', end: '2026-04-14' },
        { code: 'period', label: '期間', type: 'date_range' },
        { timezone: 'Asia/Tokyo', locale: 'ja-JP' }
      )
    ).toBe('2026-04-01 〜 2026-04-14');
    // 単一点（end: null）は開放区間ではなく単日表示とする
    expect(
      formatFieldPreviewText(
        { start: '2026-04-01', end: null },
        { code: 'period', label: '期間', type: 'date_range' }
      )
    ).toBe('2026-04-01');
    expect(
      formatFieldPreviewText(
        { start: '2026-04-01T00:30:00Z', end: '2026-04-01T02:00:00Z' },
        { code: 'slot', label: '枠', type: 'datetime_range' },
        { timezone: 'Asia/Tokyo', locale: 'ja-JP' }
      )
    ).toContain('09:30');
    expect(
      formatFieldPreviewText(
        [
          {
            key: 'ISSUE-2',
            label: '先行タスク',
            relationLabels: ['blocks'],
            direction: 'outward',
          },
        ],
        { code: 'links', label: '関連', type: 'reference' }
      )
    ).toBe('先行タスク [blocks →]');

    // v1.1.0 Markdown 安全レンダラー（生 HTML エスケープ・外部画像通信遮断・herita-attachment URI 保持）
    const safeMd = renderMarkdownToSafeHtml(
      '# 見出し\n\n<script>alert(1)</script>\n\n- **太字** と `<code>`\n- [安全リンク](https://example.com) / [危険](javascript:alert(1))\n- ![図解](herita-attachment://att000001)\n- ![外部](https://evil.example/pixel.png)'
    );
    expect(safeMd).toContain('<h1>見出し</h1>');
    expect(safeMd).not.toContain('<script>');
    expect(safeMd).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(safeMd).toContain('<strong>太字</strong>');
    expect(safeMd).toContain('<code>&lt;code&gt;</code>');
    expect(safeMd).toContain('<a href="https://example.com">安全リンク</a>');
    expect(safeMd).not.toContain('javascript:');
    expect(safeMd).toContain('<img src="herita-attachment://att000001" alt="図解">');
    expect(safeMd).not.toContain('<img src="https://evil.example/pixel.png"');
    expect(safeMd).toContain('<a href="https://evil.example/pixel.png">[画像: 外部]</a>');
    // ReDoS 回帰確認および異種記号の水平線誤判定防止
    const redosStart = Date.now();
    const redosOut = renderMarkdownToSafeHtml(`${'-  '.repeat(50)}!\n\n*-_\n\n---`);
    expect(Date.now() - redosStart).toBeLessThan(200);
    expect(redosOut).toContain('<p>*-_</p>');
    expect(redosOut).toContain('<hr>');

    // html-sanitizer のインライン添付プレースホルダー変換・外部画像除去・属性偽装防止を直接検証
    type FakeNode = {
      nodeType: number;
      tagName?: string;
      textContent: string | null;
      attrs?: Map<string, string>;
      childNodes: FakeNode[];
      getAttribute?: (k: string) => string | null;
      setAttribute?: (k: string, v: string) => void;
      appendChild?: (c: FakeNode) => FakeNode;
    };
    const makeEl = (tag: string, attrs: Record<string, string> = {}, children: FakeNode[] = []) => {
      const attrMap = new Map(Object.entries(attrs));
      const el: FakeNode = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        textContent: null,
        attrs: attrMap,
        childNodes: [...children],
        getAttribute: (k: string) => attrMap.get(k) ?? null,
        setAttribute: (k: string, v: string) => {
          attrMap.set(k, v);
        },
        appendChild: (c: FakeNode) => {
          el.childNodes.push(c);
          return c;
        },
      };
      return el;
    };
    const makeText = (text: string): FakeNode => ({
      nodeType: 3,
      textContent: text,
      childNodes: [],
    });
    const fakeDoc = {
      createElement: (tag: string) => makeEl(tag),
      createTextNode: (text: string) => makeText(text),
      createDocumentFragment: () => makeEl('#fragment'),
    } as unknown as Document;

    // Node 定数が Node.js にないため一時的に補完して検証
    const prevNode = (globalThis as { Node?: unknown }).Node;
    (globalThis as { Node?: unknown }).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
    try {
      const validImg = sanitizeDomNode(
        makeEl('img', { src: 'herita-attachment://att000001', alt: '構成図' }) as unknown as Node,
        fakeDoc,
        true
      ) as unknown as FakeNode;
      expect(validImg.tagName).toBe('SPAN');
      expect(validImg.getAttribute?.('data-herita-inline-img')).toBe('att000001');
      expect(validImg.getAttribute?.('data-herita-alt')).toBe('構成図');

      // 外部画像は完全除去
      expect(
        sanitizeDomNode(
          makeEl('img', { src: 'https://evil.example/tracker.png' }) as unknown as Node,
          fakeDoc,
          true
        )
      ).toBeNull();

      // アーカイブ内リンクは href を持たない <button> へ変換
      const inlineLink = sanitizeDomNode(
        makeEl('a', { href: 'herita-attachment://att000002' }, [
          makeText('見積書.pdf'),
        ]) as unknown as Node,
        fakeDoc,
        true
      ) as unknown as FakeNode;
      expect(inlineLink.tagName).toBe('BUTTON');
      expect(inlineLink.getAttribute?.('href')).toBeNull();
      expect(inlineLink.getAttribute?.('data-herita-inline-link')).toBe('att000002');

      // 生 HTML からの data-herita-inline-img 属性偽装は剥ぎ取られる
      const spoofedSpan = sanitizeDomNode(
        makeEl('span', { 'data-herita-inline-img': 'att000001' }, [
          makeText('偽装'),
        ]) as unknown as Node,
        fakeDoc,
        true
      ) as unknown as FakeNode;
      expect(spoofedSpan.tagName).toBe('SPAN');
      expect(spoofedSpan.getAttribute?.('data-herita-inline-img')).toBeNull();

      // <script> は除去
      expect(
        sanitizeDomNode(
          makeEl('script', {}, [makeText('alert(1)')]) as unknown as Node,
          fakeDoc,
          true
        )
      ).toBeNull();
    } finally {
      if (prevNode === undefined) {
        delete (globalThis as { Node?: unknown }).Node;
      } else {
        (globalThis as { Node?: unknown }).Node = prevNode;
      }
    }
    // 未知の将来型でも落ちずに表示できる
    expect(formatFieldPreviewText('raw', { code: 'x', label: 'X', type: 'hologram' })).toBe('raw');

    const fields: NormalizedField[] = [
      { code: 'memo', label: 'メモ', type: 'text' },
      { code: 'name', label: '名前', type: 'text' },
      { code: 'no', label: '番号', type: 'autonumber' },
    ];
    const record = {
      recordId: '7',
      fields: { memo: '先頭テキスト', name: '正式名称', no: 'INV-0007' },
    } as unknown as StoredRecord;
    expect(getRecordSummaryTitle(record, fields, 'name')).toBe('正式名称');
    expect(getRecordSummaryTitle(record, fields)).toBe('先頭テキスト');
    expect(getRecordDisplayKey(record, 'no')).toBe('INV-0007');
    expect(getRecordDisplayKey(record, null)).toBe('7');
  });

  it('builds safe migrated ZIP filenames and migrates valid legacy archives in browser without closing source', async () => {
    expect(buildMigratedZipFileName('old-export.zip', 'arc-1')).toBe('old-export-v1.herita.zip');
    expect(buildMigratedZipFileName('backup.herita.zip', 'arc-1')).toBe('backup-v1.herita.zip');
    expect(buildMigratedZipFileName('folder/legacy-dir', 'arc-1')).toBe('legacy-dir-v1.herita.zip');
    expect(buildMigratedZipFileName('folder/legacy-dir/', 'arc-1')).toBe(
      'legacy-dir-v1.herita.zip'
    );
    expect(buildMigratedZipFileName('.zip', 'legacy-arc-2025')).toBe(
      'legacy-arc-2025-v1.herita.zip'
    );
    expect(buildMigratedZipFileName('..zip', 'legacy-arc-2025')).toBe(
      'legacy-arc-2025-v1.herita.zip'
    );

    const legacy = await buildLegacyPrototypeArchive();
    const opened = await openArchive(
      await ZipArchiveSource.fromBytes(legacy.zipBytes, 'legacy-2025.zip')
    );
    try {
      expect(estimateArchiveMigrationSizeBytes(opened)).toBeGreaterThan(0);

      const res = await migrateOpenedArchiveInBrowser(opened, {
        migratedAt: '2026-12-09T14:35:00.000Z',
      });
      expect(res.summary.fileName).toBe('legacy-2025-v1.herita.zip');
      expect(res.summary.outputVerificationStatus).toBe('valid');
      expect(res.summary.collectionCount).toBe(2);
      expect(res.summary.collectionIdMap).toEqual({ a001: 'c001', a002: 'c002' });
      expect(res.sourceVerification.status).toBe('valid');

      // 変換後も元のアーカイブが閉じられずに引き続き閲覧できること
      expect(opened.getCollection('a001')?.reader.getRecordCount()).toBe(1);
      expect((await opened.verifyAllEntries()).status).toBe('valid');

      // 生成された ZIP が現行 v1.0.0 として正常に開けること
      const migratedOpened = await openArchive(
        await ZipArchiveSource.fromBytes(res.zipBytes, res.summary.fileName)
      );
      try {
        expect(migratedOpened.formatVariant).toBe('v1');
        expect(migratedOpened.startupVerification.status).toBe('valid');
        expect(migratedOpened.manifest.generator.name).toBe('herita-viewer-migrate');
      } finally {
        migratedOpened.close();
      }
    } finally {
      opened.close();
    }

    // 改ざんされた旧アーカイブはブラウザ変換で拒否され、CLI 案内付きエラーへ整形されること
    const tampered = Object.fromEntries(legacy.entries.entries());
    tampered['README.md'] = encodeUtf8('tampered');
    const tamperedOpened = await openArchive(new MemoryArchiveSource(tampered, 'tampered.zip'));
    try {
      let caught: unknown;
      try {
        await migrateOpenedArchiveInBrowser(tamperedOpened);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ArchiveIntegrityError);
      const formatted = formatBrowserMigrationError(caught);
      expect(formatted.kind).toBe('integrity');
      expect(formatted.message).toContain(MESSAGES.verification.tampered);
      expect(formatted.cliHint).toContain('--allow-tampered');
    } finally {
      tamperedOpened.close();
    }

    // 起動時検証は valid だが添付ファイルが改ざんされている場合も移行時の全件検証で拒否されること
    const tamperedAtt = Object.fromEntries(legacy.entries.entries());
    tamperedAtt['apps/a001/attachments/att000001_invoice.pdf'] = encodeUtf8('tampered-attachment');
    const tamperedAttOpened = await openArchive(
      new MemoryArchiveSource(tamperedAtt, 'tampered-att.zip')
    );
    try {
      expect(tamperedAttOpened.startupVerification.status).toBe('valid');
      await expect(migrateOpenedArchiveInBrowser(tamperedAttOpened)).rejects.toThrow(
        ArchiveIntegrityError
      );
    } finally {
      tamperedAttOpened.close();
    }

    // 未登録ファイルを含む incomplete アーカイブも拒否され、未登録件数が案内されること
    const incompleteEntries = Object.fromEntries(legacy.entries.entries());
    incompleteEntries['extra-unlisted.txt'] = encodeUtf8('unlisted');
    const incompleteOpened = await openArchive(
      new MemoryArchiveSource(incompleteEntries, 'incomplete.zip')
    );
    try {
      expect(incompleteOpened.startupVerification.status).toBe('incomplete');
      let caughtIncomplete: unknown;
      try {
        await migrateOpenedArchiveInBrowser(incompleteOpened);
      } catch (error) {
        caughtIncomplete = error;
      }
      expect(caughtIncomplete).toBeInstanceOf(ArchiveIntegrityError);
      const formattedIncomplete = formatBrowserMigrationError(caughtIncomplete);
      expect(formattedIncomplete.kind).toBe('integrity');
      expect(formattedIncomplete.message).toContain(MESSAGES.verification.incomplete);
      expect(formattedIncomplete.message).toContain('未登録ファイル 1件');
    } finally {
      incompleteOpened.close();
    }

    // 予期せぬエラー（メモリ不足等）の整形
    const unexpectedErr = formatBrowserMigrationError(
      new RangeError('Array buffer allocation failed')
    );
    expect(unexpectedErr.kind).toBe('unexpected');
    expect(unexpectedErr.message).toContain('Array buffer allocation failed');
    expect(unexpectedErr.cliHint).toBe(
      'herita migrate <元のアーカイブ> --out ./migrated.herita.zip'
    );

    // 中間版 v1.0.0（data-archive@2.0.0 collections/ 形式）もブラウザで正常移行できること
    const v200 = await buildLegacyCollectionsArchive();
    const v200Opened = await openArchive(
      await ZipArchiveSource.fromBytes(v200.zipBytes, 'v200-export.zip')
    );
    try {
      expect(v200Opened.formatVariant).toBe('legacy-v1-collections');
      const v200Res = await migrateOpenedArchiveInBrowser(v200Opened);
      expect(v200Res.summary.outputVerificationStatus).toBe('valid');
      const reopened = await openArchive(
        await ZipArchiveSource.fromBytes(v200Res.zipBytes, v200Res.summary.fileName)
      );
      try {
        expect(reopened.formatVariant).toBe('v1');
        expect(reopened.startupVerification.status).toBe('valid');
      } finally {
        reopened.close();
      }
    } finally {
      v200Opened.close();
    }
  });

  it('renders pathological markdown bracket sequences in linear time and caches attachment reads safely', async () => {
    for (const input of [
      '['.repeat(200_000),
      `${'['.repeat(100_000)}]x](`,
      `${'[x] '.repeat(50_000)}[a](https://example.com)`,
    ]) {
      const start = performance.now();
      const rendered = renderMarkdownToSafeHtml(input);
      const elapsedMs = performance.now() - start;
      expect(rendered.length).toBeGreaterThan(0);
      expect(elapsedMs).toBeLessThan(1_000);
    }
    expect(renderMarkdownToSafeHtml('[x] [a](https://example.com)')).toContain(
      '<a href="https://example.com">a</a>'
    );

    // readAttachmentCached のキャッシュヒットと失敗時キャッシュ削除を検証
    let calls = 0;
    let shouldFail = true;
    const fakeArchive = {
      readAttachment: async () => {
        calls += 1;
        if (shouldFail) throw new Error('transient');
        return { bytes: new Uint8Array([1, 2, 3]), verified: true, mismatch: null };
      },
    } as unknown as Parameters<typeof readAttachmentCached>[0];
    const fakeAtt = { attachmentId: 'att1' } as unknown as Parameters<
      typeof readAttachmentCached
    >[2];
    await expect(readAttachmentCached(fakeArchive, 'c001', fakeAtt)).rejects.toThrow('transient');
    shouldFail = false;
    const first = await readAttachmentCached(fakeArchive, 'c001', fakeAtt);
    const second = await readAttachmentCached(fakeArchive, 'c001', fakeAtt);
    expect(first).toBe(second);
    expect(calls).toBe(2);
  });
});
