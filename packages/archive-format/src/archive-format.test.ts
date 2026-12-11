import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_FORMAT_ID,
  ARCHIVE_FORMAT_MAJOR,
  ARCHIVE_FORMAT_VERSION,
  ArchiveManifestSchema,
  ArchiveRelationsFileSchema,
  assertCompatibleFormatVersion,
  assertNoCaseInsensitivePathCollision,
  assertSafeArchivePath,
  assertSafeArchiveSegment,
  assertValidAttachmentId,
  buildArtifactArchivePath,
  buildAttachmentArchivePath,
  computeAttachmentShardDir,
  findRelationCollectionIssues,
  findRelationWriteIssues,
  findSchemaWriteIssues,
  findUnsupportedFilterOps,
  getArchiveJsonSchemas,
  getStrictArchiveJsonSchemas,
  isOsMetadataPath,
  isReservedSignaturePath,
  isSafeExternalUrl,
  NormalizedCollectionSchemaFileSchema,
  NormalizedLayoutFileSchema,
  NormalizedViewsFileSchema,
  normalizeDateForIndex,
  normalizeDateTimeForIndex,
  normalizeTemporalFilterBound,
  normalizeTemporalRangeForIndex,
  normalizeTimeForIndex,
  parseFormatVersion,
  parseHeritaAttachmentUri,
  resolveCommentVisibility,
  resolveFieldType,
  resolveReferenceDirection,
  sanitizeAttachmentFileName,
  UnsafeArchivePathError,
  UnsupportedFormatVersionError,
} from './index.ts';

describe('archive-format version validation', () => {
  it('parses valid semver and accepts major version 1', () => {
    expect(parseFormatVersion(ARCHIVE_FORMAT_VERSION)).toEqual({ major: 1, minor: 1, patch: 0 });
    expect(assertCompatibleFormatVersion('1.0.0').major).toBe(ARCHIVE_FORMAT_MAJOR);
    expect(assertCompatibleFormatVersion('1.4.2')).toEqual({ major: 1, minor: 4, patch: 2 });
  });

  it('rejects unsupported major versions and malformed strings', () => {
    expect(() => assertCompatibleFormatVersion('2.0.0')).toThrow(UnsupportedFormatVersionError);
    expect(() => assertCompatibleFormatVersion('0.9.0')).toThrow(UnsupportedFormatVersionError);
    expect(() => assertCompatibleFormatVersion('1.01.0')).toThrow(UnsupportedFormatVersionError);
    expect(() => assertCompatibleFormatVersion('invalid')).toThrow(UnsupportedFormatVersionError);
  });
});

describe('archive-format path safety', () => {
  it('accepts safe relative paths', () => {
    expect(assertSafeArchivePath('manifest.json')).toBe('manifest.json');
    expect(assertSafeArchivePath('collections/c001/records.sqlite')).toBe(
      'collections/c001/records.sqlite'
    );
  });

  it('rejects ZIP Slip, absolute paths, backslashes, and control characters', () => {
    expect(() => assertSafeArchivePath('../evil.txt')).toThrow(UnsafeArchivePathError);
    expect(() => assertSafeArchivePath('collections/c001/../../etc/passwd')).toThrow(
      UnsafeArchivePathError
    );
    expect(() => assertSafeArchivePath('/abs/path.json')).toThrow(UnsafeArchivePathError);
    expect(() => assertSafeArchivePath('C:/windows/file.txt')).toThrow(UnsafeArchivePathError);
    expect(() => assertSafeArchivePath('collections\\c001\\records.sqlite')).toThrow(
      UnsafeArchivePathError
    );
    expect(() => assertSafeArchivePath('collections/c001/\x00bad.txt')).toThrow(
      UnsafeArchivePathError
    );
  });

  it('detects case-insensitive / NFC-NFD path collisions, >255 byte segments, and multi-segment IDs', () => {
    expect(() =>
      assertNoCaseInsensitivePathCollision([
        'collections/c001/schema.json',
        'collections/c001/Schema.json',
      ])
    ).toThrow(UnsafeArchivePathError);
    expect(() =>
      assertNoCaseInsensitivePathCollision([
        `collections/c001/attachments/${'ガ'.normalize('NFC')}.pdf`,
        `collections/c001/attachments/${'ガ'.normalize('NFD')}.pdf`,
      ])
    ).toThrow(UnsafeArchivePathError);
    expect(() =>
      assertSafeArchivePath(`collections/c001/attachments/${'あ'.repeat(90)}.pdf`)
    ).toThrow(UnsafeArchivePathError);
    expect(assertSafeArchiveSegment('c001')).toBe('c001');
    expect(() => assertSafeArchiveSegment('c001/attachments')).toThrow(UnsafeArchivePathError);
  });

  it('sanitizes attachment and artifact names safely (UTF-8 byte budget, NFC, Windows reserved names)', () => {
    expect(sanitizeAttachmentFileName('請求書:2026/01?.pdf... ')).toBe('請求書_2026_01_.pdf');
    expect(sanitizeAttachmentFileName('..')).toBe('file');
    expect(sanitizeAttachmentFileName('CON.txt')).toBe('_CON.txt');
    expect(sanitizeAttachmentFileName('CON..txt')).toBe('_CON.txt');
    expect(sanitizeAttachmentFileName('CON.tar.gz')).toBe('_CON.tar.gz');
    expect(sanitizeAttachmentFileName('nul')).toBe('_nul');
    const longJp = sanitizeAttachmentFileName(`${'あ'.repeat(120)}.pdf`);
    expect(new TextEncoder().encode(longJp).byteLength).toBeLessThanOrEqual(180);
    expect(longJp.endsWith('.pdf')).toBe(true);
    const nfd = 'カ\u3099.txt';
    expect(sanitizeAttachmentFileName(nfd)).toBe('ガ.txt');
    expect(buildAttachmentArchivePath('collections/c001/attachments', 'att000001', 'a/b.txt')).toBe(
      'collections/c001/attachments/att000001_a_b.txt'
    );
    expect(
      buildAttachmentArchivePath('collections/c001/attachments', 'att000001', 'a/b.txt', {
        shard: true,
      })
    ).toBe('collections/c001/attachments/000/att000001_a_b.txt');
    expect(
      buildAttachmentArchivePath('collections/c001/attachments', 'att001001', 'a/b.txt', {
        shard: true,
      })
    ).toBe('collections/c001/attachments/001/att001001_a_b.txt');
    expect(computeAttachmentShardDir('custom-id')).toMatch(/^[0-9a-f]{2}$/);
    expect(buildArtifactArchivePath('collections/c001/artifacts', 'app-settings.json')).toBe(
      'collections/c001/artifacts/app-settings.json'
    );
    expect(isOsMetadataPath('.DS_Store')).toBe(true);
    expect(isOsMetadataPath('collections/c001/Thumbs.db')).toBe(true);
    expect(isOsMetadataPath('__MACOSX/manifest.json')).toBe(true);
    expect(isOsMetadataPath('collections/c001/._schema.json')).toBe(true);
    expect(isOsMetadataPath('collections/c001/schema.json')).toBe(false);
  });
});

describe('archive-format schemas', () => {
  it('accepts generalized manifest with unknown future minor fields preserved', () => {
    const parsed = ArchiveManifestSchema.parse({
      formatVersion: '1.1.0',
      archiveId: 'arc-001',
      generator: { name: 'herita-exporter', version: '1.0.0' },
      createdAt: '2026-12-08T00:00:00.000Z',
      startedAt: '2026-12-08T00:00:00.000Z',
      finishedAt: '2026-12-08T00:00:05.000Z',
      timezone: 'Asia/Tokyo',
      source: {
        system: 'salesforce',
        sourceSystemId: 'acme.my.salesforce.com',
        origin: 'https://acme.my.salesforce.com',
        namespace: 'sales-org',
        executedBy: { id: '005xx000001', name: '山田 太郎', code: 'yamada' },
      },
      rootArchiveCollectionId: null,
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: 'Opportunity',
          name: '商談',
          accessScope: 'full',
          sourceQuery: { dialect: 'soql', expression: "StageName != 'Closed Lost'" },
          includeAttachments: true,
          startedAt: '2026-12-08T00:00:00.000Z',
          finishedAt: '2026-12-08T00:00:05.000Z',
          expectedRecordCount: 10,
          exportedRecordCount: 10,
          attachmentCount: 2,
          attachmentSavedCount: 2,
          attachmentFailedCount: 0,
          attachmentTotalBytes: 1024,
          schemaRevision: 'v62',
          artifacts: {
            layout: 'collections/c001/layout.json',
            views: 'collections/c001/views.json',
          },
          status: 'complete_for_scope',
          warnings: [],
        },
      ],
      excludedCollections: [],
      status: 'complete_for_scope',
      warnings: [],
      knownLimitations: [],
      errors: [],
      futureExtension: { customTag: 'v1.1' },
    });

    expect(parsed.format).toBe(ARCHIVE_FORMAT_ID);
    expect(parsed.source.system).toBe('salesforce');
    expect(parsed.collections[0]?.accessScope).toBe('full');
    expect(parsed.collections[0]?.isRoot).toBe(false);
    expect((parsed as Record<string, unknown>).futureExtension).toEqual({ customTag: 'v1.1' });
  });

  it('rejects non-RFC3339 timestamps in manifest', () => {
    expect(() =>
      ArchiveManifestSchema.parse({
        formatVersion: '1.0.0',
        archiveId: 'arc-002',
        generator: { name: 'test', version: '1.0.0' },
        createdAt: '2026/12/08 09:00:00',
        startedAt: '2026-12-08T00:00:00.000Z',
        finishedAt: '2026-12-08T00:00:05.000Z',
        timezone: 'Asia/Tokyo',
        source: {
          system: 'csv',
          sourceSystemId: 'local',
          origin: 'file:///local',
          executedBy: { id: 'u1', name: 'User' },
        },
        collections: [],
        excludedCollections: [],
        status: 'complete_for_scope',
        warnings: [],
        knownLimitations: [],
        errors: [],
      })
    ).toThrow();
  });

  it('validates canonical collection schema, layout, views, and structured relations', () => {
    const schema = NormalizedCollectionSchemaFileSchema.parse({
      formatVersion: '1.0.0',
      archiveCollectionId: 'c001',
      sourceSystem: 'airtable',
      sourceCollectionId: 'tblProjects',
      namespace: 'appBase123',
      name: '案件',
      revision: null,
      fields: [
        { code: 'title', label: '案件名', type: 'text', required: true },
        { code: 'is_active', label: '有効', type: 'boolean' },
        {
          code: 'stage',
          label: 'フェーズ',
          type: 'single_select',
          options: [
            { value: 'open', label: '進行中', index: 0 },
            { value: 'closed', label: '完了', index: 1 },
          ],
        },
      ],
      sourceMeta: { baseName: 'Sales CRM' },
    });
    expect(schema.fields[1]?.type).toBe('boolean');

    const layout = NormalizedLayoutFileSchema.parse({
      formatVersion: '1.0.0',
      archiveCollectionId: 'c001',
      sections: [
        { kind: 'row', fieldCodes: ['title', 'is_active'] },
        {
          kind: 'group',
          code: 'meta',
          label: 'ステータス',
          rows: [{ fieldCodes: ['stage'] }],
        },
      ],
    });
    expect(layout.sections).toHaveLength(2);

    const views = NormalizedViewsFileSchema.parse({
      formatVersion: '1.0.0',
      archiveCollectionId: 'c001',
      views: [
        {
          id: 'default',
          name: '既定一覧',
          kind: 'list',
          isDefault: true,
          fields: ['title', 'stage', 'is_active'],
          sort: [{ fieldCode: 'title', direction: 'asc' }],
        },
      ],
    });
    expect(views.views[0]?.fields).toEqual(['title', 'stage', 'is_active']);

    const relations = ArchiveRelationsFileSchema.parse({
      formatVersion: '1.0.0',
      relations: [
        {
          id: 'r001',
          type: 'reference',
          cardinality: 'one',
          source: { archiveCollectionId: 'c001', fieldCode: 'account_id' },
          targets: [
            {
              sourceSystemId: 'crm',
              sourceCollectionId: 'Account',
              archiveCollectionId: 'c002',
              status: 'included',
              key: { kind: 'record_id' },
            },
          ],
        },
        {
          id: 'r002',
          type: 'relatedRecords',
          source: { archiveCollectionId: 'c001', fieldCode: 'quotes' },
          targets: [
            {
              sourceSystemId: 'crm',
              sourceCollectionId: 'Quote',
              archiveCollectionId: 'c003',
              status: 'included',
            },
          ],
          join: [
            {
              sourceKey: { kind: 'record_id' },
              targetKey: { kind: 'field', fieldCode: 'project_id' },
            },
            {
              sourceKey: { kind: 'field', fieldCode: 'region' },
              targetKey: { kind: 'field', fieldCode: 'region' },
            },
          ],
          filter: {
            op: 'and',
            conditions: [
              { op: 'neq', fieldCode: 'status', value: 'rejected' },
              {
                op: 'not',
                condition: {
                  op: 'eq',
                  fieldCode: 'is_archived',
                  subtableCode: 'lines',
                  value: true,
                },
              },
            ],
          },
          sort: [{ fieldCode: 'quote_date', direction: 'desc' }],
        },
      ],
    });
    expect(relations.relations).toHaveLength(2);
    expect(relations.relations[1]?.join).toHaveLength(2);
    expect(findRelationWriteIssues(relations.relations[0]!)).toEqual([]);
    expect(findRelationWriteIssues(relations.relations[1]!)).toEqual([]);
  });

  it('rejects major version 2 in relations schema', () => {
    expect(() =>
      ArchiveRelationsFileSchema.parse({
        formatVersion: '2.0.0',
        relations: [],
      })
    ).toThrow();
  });

  it('generates all 6 JSON Schemas with additionalProperties, not-enum guards, named defs, and strict variants', () => {
    const schemas = getArchiveJsonSchemas();
    expect(schemas.manifest).toHaveProperty('additionalProperties', {});
    expect(schemas.relations).toHaveProperty('additionalProperties', {});
    expect(schemas.schema).toHaveProperty('additionalProperties', {});
    expect(schemas.layout).toHaveProperty('additionalProperties', {});
    expect(schemas.views).toHaveProperty('additionalProperties', {});
    expect(schemas.checksums).toHaveProperty('additionalProperties', {});

    const schemaProps = schemas.schema.properties as Record<string, Record<string, unknown>>;
    expect(schemaProps.formatVersion?.pattern).toBe('^1\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$');
    const schemaRequired = schemas.schema.required as string[];
    expect(schemaRequired).not.toContain('namespace');

    const manifestProps = schemas.manifest.properties as Record<string, Record<string, unknown>>;
    expect(manifestProps.format?.const).toBe(ARCHIVE_FORMAT_ID);

    // layout の未知セクションブランチには not: { enum } が付く
    const layoutProps = schemas.layout.properties as Record<string, Record<string, unknown>>;
    const layoutItems = layoutProps.sections?.items as Record<string, unknown> | undefined;
    const layoutSections = layoutItems?.anyOf as
      | Array<Record<string, Record<string, Record<string, unknown>>>>
      | undefined;
    expect(layoutSections?.[1]?.properties?.kind?.not).toEqual({
      enum: ['row', 'group', 'subtable', 'related_list'],
    });

    // relations は FilterExpr / RelationKeyRef を名前付き $defs で公開し、未知ブランチに not: { enum } を持つ
    const relDefs = schemas.relations.$defs as Record<string, Record<string, unknown>>;
    expect(relDefs.FilterExpr).toBeDefined();
    expect(relDefs.RelationKeyRef).toBeDefined();
    expect(relDefs.__schema0).toBeUndefined();
    const filterBranches = relDefs.FilterExpr?.anyOf as Array<
      Record<string, Record<string, Record<string, unknown>>>
    >;
    const unknownFilterBranch = filterBranches[filterBranches.length - 1];
    expect(unknownFilterBranch?.properties?.op?.not).toBeDefined();
    const keyBranches = relDefs.RelationKeyRef?.anyOf as Array<
      Record<string, Record<string, Record<string, unknown>>>
    >;
    expect(keyBranches[keyBranches.length - 1]?.properties?.kind?.not).toEqual({
      enum: ['record_id', 'field'],
    });

    // strict 版は未知値フォールバックが除去される
    const strict = getStrictArchiveJsonSchemas();
    const strictLayoutItems = (
      strict.layout.properties as Record<string, Record<string, Record<string, unknown>>>
    ).sections?.items as Record<string, unknown>;
    expect(strictLayoutItems.anyOf).toBeUndefined();
    expect(strictLayoutItems.oneOf).toBeDefined();
    const strictRelDefs = strict.relations.$defs as Record<string, Record<string, unknown>>;
    const strictKeyBranches = strictRelDefs.RelationKeyRef?.anyOf as Array<Record<string, unknown>>;
    expect(strictKeyBranches).toHaveLength(2);

    // strict 版 schema はサブテーブル内の禁止型を除外する
    const strictSchemaProps = strict.schema.properties as Record<string, unknown>;
    const strictFieldsItems = (strictSchemaProps.fields as Record<string, unknown>).items as Record<
      string,
      unknown
    >;
    const strictSubFields = (strictFieldsItems.properties as Record<string, unknown>)
      .subtableFields as Record<string, unknown>;
    const strictSubItems = strictSubFields.items as Record<string, unknown>;
    const strictSubProps = strictSubItems.properties as Record<string, Record<string, unknown>>;
    const strictSubTypeEnum = strictSubProps.type?.enum as string[];
    expect(strictSubTypeEnum).not.toContain('subtable');
    expect(strictSubTypeEnum).not.toContain('related_list');
    expect(strictSubTypeEnum).not.toContain('record_id');

    // strict 版 relations は書き込み規則（if/then・dependentRequired）を保持する
    const strictRelItems = (
      strict.relations.properties as Record<string, Record<string, Record<string, unknown>>>
    ).relations?.items as Record<string, unknown>;
    expect(Array.isArray(strictRelItems.allOf)).toBe(true);
    expect((strictRelItems.allOf as unknown[]).length).toBe(3);
    const strictRelProps = strictRelItems.properties as Record<string, Record<string, unknown>>;
    expect(strictRelProps.source?.dependentRequired).toEqual({ subtableCode: ['fieldCode'] });
    const strictTargetItems = (strictRelProps.targets?.items ?? {}) as Record<string, unknown>;
    expect(Array.isArray(strictTargetItems.allOf)).toBe(true);
  });
});

describe('archive-format forward compatibility (unknown enum values)', () => {
  const baseSchemaFile = {
    formatVersion: '1.1.0',
    archiveCollectionId: 'c001',
    sourceSystem: 'notion',
    sourceCollectionId: 'db1',
    name: 'タスク',
    revision: null,
  };

  it('keeps unknown field types and resolves them to json for reading', () => {
    const parsed = NormalizedCollectionSchemaFileSchema.parse({
      ...baseSchemaFile,
      fields: [
        { code: 'embedding', label: 'ベクトル', type: 'vector' },
        {
          code: 'lines',
          label: '明細',
          type: 'subtable',
          subtableFields: [
            { code: 'shape', label: '形状', type: 'polygon' },
            { code: 'nested', label: '入れ子', type: 'subtable' },
            { code: 'rel', label: '関連', type: 'related_list' },
            { code: 'pk', label: '主キー', type: 'record_id' },
          ],
        },
      ],
    });
    expect(parsed.fields[0]?.type).toBe('vector');
    expect(resolveFieldType(parsed.fields[0]!.type)).toBe('json');
    expect(resolveFieldType('currency')).toBe('currency');
    expect(findSchemaWriteIssues(parsed)).toHaveLength(5);
  });

  it('skips unknown relation types whose shape differs, but still rejects malformed known types', () => {
    const parsed = ArchiveRelationsFileSchema.parse({
      formatVersion: '1.4.0',
      relations: [
        { id: 'future1', type: 'rollup', aggregate: { fn: 'sum' } },
        {
          id: 'future2',
          type: 'teleport',
          source: { archiveCollectionId: 'c001', fieldCode: 'k' },
          targets: [
            {
              sourceSystemId: 's',
              sourceCollectionId: 'x',
              archiveCollectionId: null,
              status: 'not_included',
            },
          ],
        },
      ],
    });
    expect(parsed.relations.map((r) => r.id)).toEqual(['future2']);
    expect(() =>
      ArchiveRelationsFileSchema.parse({
        formatVersion: '1.0.0',
        relations: [{ id: 'r1', type: '' }],
      })
    ).toThrow();
    expect(() =>
      ArchiveRelationsFileSchema.parse({
        formatVersion: '1.0.0',
        relations: [
          { id: 'r1', type: 'lookup', source: { archiveCollectionId: 'c001', fieldCode: 'k' } },
        ],
      })
    ).toThrow();
  });

  it('drops unknown layout section kinds but still rejects malformed known kinds', () => {
    const layout = NormalizedLayoutFileSchema.parse({
      formatVersion: '1.1.0',
      archiveCollectionId: 'c001',
      sections: [
        { kind: 'row', fieldCodes: ['a'] },
        { kind: 'tabs', tabs: [{ label: 'x' }] },
      ],
    });
    expect(layout.sections).toEqual([{ kind: 'row', fieldCodes: ['a'] }]);
    expect(() =>
      NormalizedLayoutFileSchema.parse({
        formatVersion: '1.0.0',
        archiveCollectionId: 'c001',
        sections: [{ kind: 'row' }],
      })
    ).toThrow();
  });

  it('maps unknown filter operators and key kinds to explicit unsupported nodes', () => {
    const relations = ArchiveRelationsFileSchema.parse({
      formatVersion: '1.2.0',
      relations: [
        {
          id: 'r001',
          type: 'graphEdge',
          cardinality: 'several',
          source: { archiveCollectionId: 'c001', fieldCode: 'peer' },
          targets: [
            {
              sourceSystemId: 's',
              sourceCollectionId: 'x',
              archiveCollectionId: null,
              status: 'archived_elsewhere',
              key: { kind: 'composite', fields: ['a', 'b'] },
            },
          ],
          filter: {
            op: 'and',
            conditions: [
              { op: 'eq', fieldCode: 'a', value: 1 },
              { op: 'within_radius', fieldCode: 'geo', value: 10 },
            ],
          },
        },
      ],
    });
    const rel = relations.relations[0]!;
    expect(rel.type).toBe('graphEdge');
    expect(rel.cardinality).toBe('many');
    expect(rel.targets[0]?.status).toBe('unsupported');
    expect(rel.targets[0]?.key).toEqual({ kind: '$unsupported', sourceKind: 'composite' });
    expect(findUnsupportedFilterOps(rel.filter)).toEqual(['within_radius']);
    expect(findRelationWriteIssues(rel).length).toBeGreaterThan(0);
  });

  it('reads unknown status values with safe fallbacks', () => {
    const parsed = ArchiveManifestSchema.parse({
      formatVersion: '1.3.0',
      archiveId: 'arc-003',
      generator: { name: 'future', version: '9.0.0' },
      createdAt: '2026-12-08T00:00:00.000Z',
      startedAt: '2026-12-08T00:00:00.000Z',
      finishedAt: '2026-12-08T00:00:05.000Z',
      timezone: 'UTC',
      source: {
        system: 'x',
        sourceSystemId: 'x',
        origin: 'x',
        executedBy: { id: 'u', name: 'u' },
      },
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: '1',
          name: 'n',
          accessScope: 'delegated',
          sourceQuery: null,
          includeAttachments: false,
          startedAt: '2026-12-08T00:00:00.000Z',
          finishedAt: '2026-12-08T00:00:05.000Z',
          expectedRecordCount: null,
          exportedRecordCount: 0,
          attachmentCount: 0,
          attachmentSavedCount: 0,
          attachmentFailedCount: 0,
          attachmentTotalBytes: 0,
          schemaRevision: null,
          status: 'verified_complete',
          warnings: [],
        },
      ],
      excludedCollections: [
        {
          sourceCollectionId: '9',
          name: null,
          reason: 'archived_separately',
          referencedBy: [],
        },
      ],
      status: 'verified_complete',
      warnings: [],
      knownLimitations: [],
      errors: [{ scope: 'blob_store', message: 'x' }],
    });
    expect(parsed.status).toBe('partial');
    expect(parsed.collections[0]?.status).toBe('partial');
    expect(parsed.collections[0]?.accessScope).toBe('unknown');
    expect(parsed.excludedCollections[0]?.reason).toBe('archived_separately');
    expect(parsed.errors[0]?.scope).toBe('archive');
  });
});

describe('archive-format relation write rules', () => {
  const target = {
    sourceSystemId: 's',
    sourceCollectionId: 'Account',
    archiveCollectionId: 'c002',
    status: 'included' as const,
  };

  it('requires explicit keys, single targets where applicable, and join conditions', () => {
    const parse = (rel: unknown) =>
      ArchiveRelationsFileSchema.parse({
        formatVersion: '1.0.0',
        relations: [rel],
      }).relations[0]!;

    expect(
      findRelationWriteIssues(
        parse({
          id: 'r1',
          type: 'lookup',
          source: { archiveCollectionId: 'c001', fieldCode: 'k' },
          targets: [target],
        })
      ).join(' ')
    ).toContain('must declare a key');
    expect(
      findRelationWriteIssues(
        parse({
          id: 'r2',
          type: 'lookup',
          source: { archiveCollectionId: 'c001', fieldCode: 'k' },
          targets: [
            { ...target, key: { kind: 'record_id' } },
            { ...target, sourceCollectionId: 'Lead', key: { kind: 'record_id' } },
          ],
        })
      ).join(' ')
    ).toContain('exactly one target');
    expect(
      findRelationWriteIssues(
        parse({
          id: 'r3',
          type: 'reference',
          source: { archiveCollectionId: 'c001', fieldCode: 'what_id' },
          targets: [
            { ...target, key: { kind: 'record_id' } },
            {
              ...target,
              sourceCollectionId: 'Opportunity',
              archiveCollectionId: null,
              status: 'not_included',
              key: { kind: 'record_id' },
            },
          ],
        })
      )
    ).toEqual([]);
    expect(
      findRelationWriteIssues(
        parse({
          id: 'r4',
          type: 'relatedRecords',
          source: { archiveCollectionId: 'c001', fieldCode: 'l' },
          targets: [target],
        })
      ).join(' ')
    ).toContain('join condition');
    expect(
      findRelationWriteIssues(
        parse({
          id: 'r5',
          type: 'reference',
          source: { archiveCollectionId: 'c001', fieldCode: 'k' },
          targets: [{ ...target, archiveCollectionId: null, key: { kind: 'record_id' } }],
        })
      ).join(' ')
    ).toContain('archiveCollectionId is null');
    expect(
      findRelationWriteIssues(
        parse({
          id: 'r6',
          type: 'relatedRecords',
          label: '紐づく商談一覧',
          source: { archiveCollectionId: 'c001' },
          targets: [target],
          join: [
            {
              sourceKey: { kind: 'record_id' },
              targetKey: { kind: 'field', fieldCode: 'account_id' },
            },
          ],
        })
      )
    ).toEqual([]);
    expect(
      findRelationWriteIssues(
        parse({
          id: 'r7',
          type: 'reference',
          source: { archiveCollectionId: 'c001' },
          targets: [{ ...target, key: { kind: 'record_id' } }],
        })
      ).join(' ')
    ).toContain('source.fieldCode');
  });

  it('reports relations whose source or included target collection is not in the archive', () => {
    const relation = ArchiveRelationsFileSchema.parse({
      formatVersion: '1.0.0',
      relations: [
        {
          id: 'r1',
          type: 'reference',
          source: { archiveCollectionId: 'c009', fieldCode: 'k' },
          targets: [
            { ...target, archiveCollectionId: 'c404', key: { kind: 'record_id' } },
            {
              ...target,
              archiveCollectionId: null,
              status: 'not_included',
              key: { kind: 'record_id' },
            },
          ],
        },
      ],
    }).relations[0]!;
    const issues = findRelationCollectionIssues(relation, new Set(['c001', 'c002']));
    expect(issues).toHaveLength(2);
    expect(issues.join(' ')).toContain('"c009"');
    expect(issues.join(' ')).toContain('"c404"');
    expect(findRelationCollectionIssues(relation, new Set(['c009', 'c404']))).toEqual([]);
  });
});

describe('archive-format datetime normalization', () => {
  it('normalizes RFC 3339 datetimes to UTC and rejects values without offsets', () => {
    expect(normalizeDateTimeForIndex('2026-12-08T09:00:00+09:00')).toBe('2026-12-08T00:00:00.000Z');
    expect(normalizeDateTimeForIndex('2026-12-08T09:00:00.000+0000')).toBe(
      '2026-12-08T09:00:00.000Z'
    );
    expect(normalizeDateTimeForIndex('2026-12-08 09:00Z')).toBe('2026-12-08T09:00:00.000Z');
    expect(normalizeDateTimeForIndex('2026-12-08T09:00:00')).toBeNull();
    expect(normalizeDateTimeForIndex('2026/12/08 09:00')).toBeNull();
  });

  it('rejects impossible calendar dates, 24:00, leap seconds, and out-of-range offsets instead of rolling over', () => {
    expect(normalizeDateTimeForIndex('2026-02-30T00:00:00Z')).toBeNull();
    expect(normalizeDateTimeForIndex('2026-02-31T10:00:00+09:00')).toBeNull();
    expect(normalizeDateTimeForIndex('2026-12-08T24:00:00Z')).toBeNull();
    expect(normalizeDateTimeForIndex('2026-12-31T23:59:60Z')).toBeNull();
    expect(normalizeDateTimeForIndex('2026-12-08T09:00:00+24:00')).toBeNull();
    expect(normalizeDateTimeForIndex('2026-12-08T09:00:00+09:60')).toBeNull();
    expect(normalizeDateTimeForIndex('2024-02-29T23:30:00-01:00')).toBe('2024-03-01T00:30:00.000Z');
  });

  it('validates calendar dates and wall-clock times', () => {
    expect(normalizeDateForIndex('2024-02-29')).toBe('2024-02-29');
    expect(normalizeDateForIndex('2025-02-29')).toBeNull();
    expect(normalizeTimeForIndex('09:05')).toBe('09:05:00');
    expect(normalizeTimeForIndex('23:59:59.5')).toBe('23:59:59.5');
    expect(normalizeTimeForIndex('24:00')).toBeNull();
  });

  it('normalizes date_range / datetime_range values and filter bounds consistently', () => {
    expect(
      normalizeTemporalRangeForIndex('date_range', { start: '2026-04-01', end: '2026-04-05' })
    ).toBe('2026-04-01');
    expect(
      normalizeTemporalRangeForIndex('datetime_range', {
        start: null,
        end: '2026-04-05T09:00:00+09:00',
      })
    ).toBe('2026-04-05T00:00:00.000Z');
    // 暦日単独の境界比較では lte / gt に日末時刻を補完し、混在データと整合させる
    expect(normalizeTemporalFilterBound('datetime_range', 'gte', '2026-04-01')).toBe('2026-04-01');
    expect(normalizeTemporalFilterBound('datetime_range', 'lte', '2026-04-01')).toBe(
      '2026-04-01T23:59:59.999Z'
    );
    expect(normalizeTemporalFilterBound('datetime_range', 'gt', '2026-04-01')).toBe(
      '2026-04-01T23:59:59.999Z'
    );
    expect(normalizeTemporalFilterBound('datetime_range', 'lte', '2026-04-01T09:00:00+09:00')).toBe(
      '2026-04-01T00:00:00.000Z'
    );
    // datetime / created_at / updated_at でも暦日境界の lte / gt が同日末尾へ拡張される
    expect(normalizeTemporalFilterBound('datetime', 'lte', '2026-01-05')).toBe(
      '2026-01-05T23:59:59.999Z'
    );
    expect(normalizeTemporalFilterBound('datetime', 'gt', '2026-01-05')).toBe(
      '2026-01-05T23:59:59.999Z'
    );
    expect(normalizeTemporalFilterBound('datetime', 'gte', '2026-01-05')).toBe(
      '2026-01-05T00:00:00.000Z'
    );
    expect(normalizeTemporalFilterBound('created_at', 'lte', '2026-01-05')).toBe(
      '2026-01-05T23:59:59.999Z'
    );
    expect(normalizeTemporalFilterBound('updated_at', 'lte', '2026-01-05')).toBe(
      '2026-01-05T23:59:59.999Z'
    );
    // 0001〜0099 年の暦日を正しく検証し、4 桁年を超えるオーバーフロー日時は null にする
    expect(normalizeDateForIndex('0001-01-01')).toBe('0001-01-01');
    expect(normalizeDateForIndex('0099-12-31')).toBe('0099-12-31');
    expect(normalizeDateForIndex('0004-02-29')).toBe('0004-02-29');
    expect(normalizeDateForIndex('0005-02-29')).toBeNull();
    expect(normalizeDateTimeForIndex('0050-06-15T00:00:00Z')).toBe('0050-06-15T00:00:00.000Z');
    expect(normalizeDateTimeForIndex('9999-12-31T23:59:59-09:00')).toBeNull();
  });
});

describe('archive-format v1.1.0 security and schema extensions', () => {
  it('validates reserved signature paths, attachment IDs, inline URIs, and external URLs', () => {
    expect(isReservedSignaturePath('signatures/checksums.json.jws')).toBe(true);
    expect(isReservedSignaturePath('signatures/checksums.json.sig')).toBe(true);
    expect(isReservedSignaturePath('signatures/checksums.json.tsr')).toBe(true);
    expect(isReservedSignaturePath('signatures/evil.txt')).toBe(false);
    expect(isReservedSignaturePath('signatures/sub/checksums.json.jws')).toBe(false);
    expect(isReservedSignaturePath('signatures/checksums.json.')).toBe(false);
    expect(isReservedSignaturePath('signatures/checksums.json..jws')).toBe(false);

    expect(assertValidAttachmentId('att000001')).toBe('att000001');
    expect(assertValidAttachmentId('img_cover-01')).toBe('img_cover-01');
    expect(() => assertValidAttachmentId('../escape')).toThrow(UnsafeArchivePathError);
    expect(() => assertValidAttachmentId('bad/id')).toThrow(UnsafeArchivePathError);
    expect(() => assertValidAttachmentId('bad id')).toThrow(UnsafeArchivePathError);

    expect(parseHeritaAttachmentUri('herita-attachment://att000001')).toBe('att000001');
    expect(parseHeritaAttachmentUri('  herita-attachment://img_1  ')).toBe('img_1');
    expect(parseHeritaAttachmentUri('herita-attachment://../secret')).toBeNull();
    expect(parseHeritaAttachmentUri('herita-attachment://att000001?x=1')).toBeNull();
    expect(parseHeritaAttachmentUri('https://example.com/a.png')).toBeNull();

    expect(isSafeExternalUrl('https://drive.google.com/file/d/abc')).toBe(true);
    expect(isSafeExternalUrl('http://intranet.example/doc')).toBe(true);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeExternalUrl('data:text/html,hi')).toBe(false);
  });

  it('validates v1.1.0 views, collection sourceSystem, and visibility / direction resolvers', () => {
    const parsedViews = NormalizedViewsFileSchema.parse({
      formatVersion: ARCHIVE_FORMAT_VERSION,
      archiveCollectionId: 'c001',
      views: [
        {
          id: 'v-board',
          name: 'カンバン',
          kind: 'board',
          fields: ['title', 'status'],
          groupByFieldCode: 'status',
        },
        {
          id: 'v-timeline',
          name: 'スケジュール',
          kind: 'timeline',
          fields: ['title', 'period'],
          dateFieldCode: 'period',
          endDateFieldCode: 'due_date',
        },
        {
          id: 'v-gallery',
          name: 'ギャラリー',
          kind: 'gallery',
          fields: ['title'],
          coverFieldCode: 'cover_img',
        },
      ],
    });
    expect(parsedViews.views).toHaveLength(3);
    expect(parsedViews.views[0]?.groupByFieldCode).toBe('status');
    expect(parsedViews.views[1]?.endDateFieldCode).toBe('due_date');
    expect(parsedViews.views[2]?.coverFieldCode).toBe('cover_img');

    expect(resolveCommentVisibility('internal')).toBe('internal');
    expect(resolveCommentVisibility('restricted')).toBe('restricted');
    expect(resolveCommentVisibility('unknown_vis')).toBe('unknown');

    expect(resolveReferenceDirection('outward')).toBe('outward');
    expect(resolveReferenceDirection('bidirectional')).toBe('bidirectional');
    expect(resolveReferenceDirection('sideways')).toBeNull();
  });
});
