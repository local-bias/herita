import {
  ARCHIVE_FORMAT_ID,
  ARCHIVE_FORMAT_VERSION,
  type ArchiveChecksumsFile,
  type ArchiveCollectionManifestEntry,
  type ArchiveManifest,
  ArchiveManifestSchema,
  type ArchiveRelation,
  ArchiveRelationsFileSchema,
  assertSafeArchivePath,
  assertSafeArchiveSegment,
  getArchiveCollectionDir,
  getArchiveCollectionFilePaths,
  LegacyCollectionsManifestSchema,
  LegacyCollectionsRelationsFileSchema,
  type LegacyCollectionsSingleTargetRelation,
  type NormalizedCollectionSchemaFile,
  NormalizedCollectionSchemaFileSchema,
  type NormalizedLayoutFile,
  NormalizedLayoutFileSchema,
  type NormalizedViewsFile,
  NormalizedViewsFileSchema,
  type ParsedRelationFilterExpr,
  type RelationJoinCondition,
  type RelationKeyRef,
  type RelationSortClause,
  type RelationTarget,
} from '@herita/archive-format';
import { KINTONE_RECORD_ID_FIELD } from '../adapters/kintone.ts';
import { decodeUtf8 } from '../crypto/checksum.ts';
import type { ArchiveSource } from '../source/archive-source.ts';
import { CollectionSqliteReader } from '../sqlite/sqlite-reader.ts';
import type {
  ChecksumMismatch,
  LoadedArchiveCollection,
  OpenArchiveOptions,
} from './archive-reader.ts';

const toLegacyCollectionsKeyRef = (
  fieldCode: string,
  treatUnderscoreIdAsRecordId: boolean
): RelationKeyRef =>
  fieldCode === '$id' || (treatUnderscoreIdAsRecordId && fieldCode === '_id')
    ? { kind: 'record_id' }
    : { kind: 'field', fieldCode };

const rewriteFilterRecordIdCode = (
  expr: ParsedRelationFilterExpr | undefined,
  recordIdCode: string | null
): ParsedRelationFilterExpr | undefined => {
  if (!expr || !recordIdCode) return expr;
  if (expr.op === '$unsupported') return expr;
  if (expr.op === 'and' || expr.op === 'or') {
    return {
      ...expr,
      conditions: expr.conditions.map((c) => rewriteFilterRecordIdCode(c, recordIdCode)!),
    };
  }
  if (expr.op === 'not') {
    return { ...expr, condition: rewriteFilterRecordIdCode(expr.condition, recordIdCode)! };
  }
  if ('fieldCode' in expr && expr.fieldCode === '_id' && !expr.subtableCode) {
    return { ...expr, fieldCode: recordIdCode };
  }
  return expr;
};

const rewriteSortRecordIdCode = (
  sort: readonly RelationSortClause[] | undefined,
  recordIdCode: string | null
): RelationSortClause[] | undefined => {
  if (!sort || !recordIdCode) return sort ? [...sort] : undefined;
  return sort.map((clause) =>
    clause.fieldCode === '_id' ? { ...clause, fieldCode: recordIdCode } : clause
  );
};

const normalizeIntermediateSchema = (
  rawSchema: NormalizedCollectionSchemaFile
): {
  schema: NormalizedCollectionSchemaFile;
  legacyIdAliasTarget: string | null;
  hasLiteralUnderscoreId: boolean;
  recordIdFieldCodes: string[];
} => {
  let displayKeyFieldCode = rawSchema.displayKeyFieldCode ?? null;
  let changed = false;

  const updatedFields = rawSchema.fields.map((field) => {
    // 中間版 v1.0.0（data-archive@2.0.0 等）では RECORD_NUMBER が record_id 型にマップされていたため補正する
    if (field.sourceType === 'RECORD_NUMBER' && field.type === 'record_id') {
      changed = true;
      if (!displayKeyFieldCode) displayKeyFieldCode = field.code;
      return { ...field, type: 'autonumber' as const };
    }
    return field;
  });

  let finalFields = updatedFields;
  if (
    rawSchema.sourceSystem === 'kintone' &&
    !updatedFields.some((f) => f.type === 'record_id') &&
    !updatedFields.some((f) => f.code === KINTONE_RECORD_ID_FIELD.code)
  ) {
    changed = true;
    finalFields = [KINTONE_RECORD_ID_FIELD, ...updatedFields];
  }

  const schema: NormalizedCollectionSchemaFile = changed
    ? NormalizedCollectionSchemaFileSchema.parse({
        ...rawSchema,
        ...(displayKeyFieldCode ? { displayKeyFieldCode } : {}),
        fields: finalFields,
      })
    : rawSchema;

  const hasLiteralUnderscoreId = schema.fields.some((f) => f.code === '_id');
  const recordIdFields = schema.fields.filter((f) => f.type === 'record_id');
  const recordIdField = recordIdFields[0];
  const legacyIdAliasTarget = !hasLiteralUnderscoreId && recordIdField ? recordIdField.code : null;

  return {
    schema,
    legacyIdAliasTarget,
    hasLiteralUnderscoreId,
    recordIdFieldCodes: recordIdFields.map((f) => f.code),
  };
};

const convertIntermediateRelation = (
  rel: ArchiveRelation | LegacyCollectionsSingleTargetRelation,
  recordIdAliasByCollection: ReadonlyMap<string, string | null>,
  hasLiteralUnderscoreIdByCollection: ReadonlyMap<string, boolean>
): ArchiveRelation => {
  if (Array.isArray((rel as { targets?: unknown }).targets)) {
    return rel as ArchiveRelation;
  }

  const legacyRel = rel as LegacyCollectionsSingleTargetRelation;
  const targetArchiveId =
    legacyRel.status === 'included' ? legacyRel.targetArchiveCollectionId : null;
  const targetAliasCode =
    targetArchiveId !== null ? (recordIdAliasByCollection.get(targetArchiveId) ?? null) : null;
  const sourceAllowsUnderscoreAlias =
    hasLiteralUnderscoreIdByCollection.get(legacyRel.source.collectionId) !== true;
  const targetAllowsUnderscoreAlias =
    targetArchiveId !== null
      ? hasLiteralUnderscoreIdByCollection.get(targetArchiveId) !== true
      : true;

  const targetKey =
    (legacyRel.type === 'lookup' || legacyRel.type === 'reference') && legacyRel.target.fieldCode
      ? toLegacyCollectionsKeyRef(legacyRel.target.fieldCode, targetAllowsUnderscoreAlias)
      : undefined;

  const target: RelationTarget = {
    ...(legacyRel.target.sourceSystem ? { sourceSystem: legacyRel.target.sourceSystem } : {}),
    sourceSystemId: legacyRel.target.sourceSystemId,
    sourceCollectionId: legacyRel.target.sourceCollectionId,
    namespace: legacyRel.target.namespace ?? null,
    archiveCollectionId: targetArchiveId,
    status: legacyRel.status,
    ...(targetKey ? { key: targetKey } : {}),
  };

  const join: RelationJoinCondition[] | undefined =
    legacyRel.type === 'relatedRecords' &&
    legacyRel.sourceJoinFieldCode &&
    legacyRel.target.fieldCode
      ? [
          {
            sourceKey: toLegacyCollectionsKeyRef(
              legacyRel.sourceJoinFieldCode,
              sourceAllowsUnderscoreAlias
            ),
            targetKey: toLegacyCollectionsKeyRef(
              legacyRel.target.fieldCode,
              targetAllowsUnderscoreAlias
            ),
          },
        ]
      : undefined;

  const isAction = legacyRel.type === 'action';
  const filter = rewriteFilterRecordIdCode(legacyRel.filter, targetAliasCode);
  const sort = rewriteSortRecordIdCode(legacyRel.sort, targetAliasCode);

  return {
    id: legacyRel.id,
    type: legacyRel.type,
    ...(isAction ? { name: legacyRel.source.fieldCode } : {}),
    ...(legacyRel.cardinality ? { cardinality: legacyRel.cardinality } : {}),
    source: {
      archiveCollectionId: legacyRel.source.collectionId,
      ...(!isAction ? { fieldCode: legacyRel.source.fieldCode } : {}),
      ...(!isAction && legacyRel.source.subtableCode
        ? { subtableCode: legacyRel.source.subtableCode }
        : {}),
    },
    targets: [target],
    ...(join ? { join } : {}),
    ...(legacyRel.fieldMappings && legacyRel.fieldMappings.length > 0
      ? { fieldMappings: legacyRel.fieldMappings }
      : {}),
    ...(filter !== undefined ? { filter } : {}),
    ...(legacyRel.sourceFilter !== undefined ? { sourceFilter: legacyRel.sourceFilter } : {}),
    ...(sort && sort.length > 0 ? { sort } : {}),
    ...(legacyRel.displayFields ? { displayFields: legacyRel.displayFields } : {}),
    ...(legacyRel.rawDefinition !== undefined ? { rawDefinition: legacyRel.rawDefinition } : {}),
  };
};

const readAndVerifyOptionalParsedJson = async <T>(
  source: ArchiveSource,
  path: string,
  checksums: ArchiveChecksumsFile,
  mismatches: ChecksumMismatch[],
  warnings: string[],
  checkBytes: (path: string, bytes: Uint8Array) => Promise<void>,
  parser: { safeParse: (input: unknown) => { success: true; data: T } | { success: false } }
): Promise<T | undefined> => {
  if (!source.hasEntry(path)) {
    const expected = Object.hasOwn(checksums.entries, path) ? checksums.entries[path] : undefined;
    if (expected) {
      mismatches.push({
        path,
        reason: 'missing_file',
        expectedSha256: expected.sha256,
        expectedBytes: expected.bytes,
      });
    }
    return undefined;
  }
  const rawBytes = await source.readBytes(path);
  await checkBytes(path, rawBytes);
  try {
    const parsedJson: unknown = JSON.parse(decodeUtf8(rawBytes));
    const result = parser.safeParse(parsedJson);
    if (!result.success) {
      warnings.push(`Optional file "${path}" failed schema validation and was ignored.`);
      return undefined;
    }
    return result.data;
  } catch (error) {
    warnings.push(
      `Optional file "${path}" could not be parsed as JSON and was ignored: ${error instanceof Error ? error.message : String(error)}`
    );
    return undefined;
  }
};

/**
 * 中間版 v1.0.0 アーカイブ（`collections/` 構造かつ旧 `queryCondition` / 単一 `target` リレーション・
 * `data-archive@2.0.0` 等）を検証付きで読み込み、現行 v1.0.0 モデルへ透過変換する。
 */
export const loadLegacyCollectionsArchive = async (params: {
  source: ArchiveSource;
  rawManifest: unknown;
  rawRelations: unknown;
  checksums: ArchiveChecksumsFile;
  mismatches: ChecksumMismatch[];
  warnings?: string[];
  checkBytes: (path: string, bytes: Uint8Array) => Promise<void>;
  options: OpenArchiveOptions;
  createLoadError: (message: string) => Error;
}): Promise<{
  manifest: ArchiveManifest;
  relations: ArchiveRelation[];
  collections: LoadedArchiveCollection[];
}> => {
  const { source, checksums, mismatches, checkBytes, options, createLoadError } = params;
  const warnings = params.warnings ?? [];

  const legacyManifest = LegacyCollectionsManifestSchema.parse(params.rawManifest);
  const legacyRelationsFile = LegacyCollectionsRelationsFileSchema.parse(params.rawRelations);

  const normalizedCollections: ArchiveCollectionManifestEntry[] = legacyManifest.collections.map(
    (col) => {
      const { queryCondition, sourceQuery, ...rest } = col;
      const resolvedSourceQuery =
        sourceQuery !== undefined
          ? sourceQuery
          : queryCondition && queryCondition.trim().length > 0
            ? { dialect: legacyManifest.source.system, expression: queryCondition.trim() }
            : null;
      return {
        ...rest,
        sourceQuery: resolvedSourceQuery,
      };
    }
  );

  const manifest = ArchiveManifestSchema.parse({
    ...legacyManifest,
    format: ARCHIVE_FORMAT_ID,
    collections: normalizedCollections,
  });

  const loadedCollections: LoadedArchiveCollection[] = [];
  const seenCollectionIds = new Set<string>();
  const recordIdAliasByCollection = new Map<string, string | null>();
  const hasLiteralUnderscoreIdByCollection = new Map<string, boolean>();

  try {
    for (const colManifest of manifest.collections) {
      assertSafeArchiveSegment(colManifest.archiveCollectionId);
      if (seenCollectionIds.has(colManifest.archiveCollectionId)) {
        throw createLoadError(
          `Duplicate archiveCollectionId in manifest.json: ${colManifest.archiveCollectionId}`
        );
      }
      seenCollectionIds.add(colManifest.archiveCollectionId);

      const paths = getArchiveCollectionFilePaths(colManifest.archiveCollectionId);
      assertSafeArchivePath(paths.schema);
      assertSafeArchivePath(paths.recordsSqlite);

      if (!source.hasEntry(paths.schema)) {
        throw createLoadError(`Required archive file is missing: ${paths.schema}`);
      }
      const schemaRawBytes = await source.readBytes(paths.schema);
      await checkBytes(paths.schema, schemaRawBytes);
      let schemaJson: unknown;
      try {
        schemaJson = JSON.parse(decodeUtf8(schemaRawBytes));
      } catch (error) {
        throw createLoadError(
          `Failed to parse JSON "${paths.schema}": ${error instanceof Error ? error.message : String(error)}`
        );
      }
      const parsedRawSchema = NormalizedCollectionSchemaFileSchema.parse(schemaJson);
      const { schema, legacyIdAliasTarget, hasLiteralUnderscoreId, recordIdFieldCodes } =
        normalizeIntermediateSchema(parsedRawSchema);
      recordIdAliasByCollection.set(colManifest.archiveCollectionId, legacyIdAliasTarget);
      hasLiteralUnderscoreIdByCollection.set(
        colManifest.archiveCollectionId,
        hasLiteralUnderscoreId
      );

      if (source.hasEntry(paths.sourceSchema)) {
        const sourceSchemaBytes = await source.readBytes(paths.sourceSchema);
        await checkBytes(paths.sourceSchema, sourceSchemaBytes);
        try {
          JSON.parse(decodeUtf8(sourceSchemaBytes));
        } catch (error) {
          warnings.push(
            `Optional file "${paths.sourceSchema}" could not be parsed as JSON: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      } else if (Object.hasOwn(checksums.entries, paths.sourceSchema)) {
        const expected = checksums.entries[paths.sourceSchema];
        mismatches.push({
          path: paths.sourceSchema,
          reason: 'missing_file',
          expectedSha256: expected?.sha256,
          expectedBytes: expected?.bytes,
        });
      }

      const layout = await readAndVerifyOptionalParsedJson<NormalizedLayoutFile>(
        source,
        paths.layout,
        checksums,
        mismatches,
        warnings,
        checkBytes,
        NormalizedLayoutFileSchema
      );
      const rawViews = await readAndVerifyOptionalParsedJson<NormalizedViewsFile>(
        source,
        paths.views,
        checksums,
        mismatches,
        warnings,
        checkBytes,
        NormalizedViewsFileSchema
      );
      const views: NormalizedViewsFile | undefined = rawViews
        ? {
            ...rawViews,
            views: rawViews.views.map((view) => {
              const filter = rewriteFilterRecordIdCode(view.filter, legacyIdAliasTarget);
              const sort = rewriteSortRecordIdCode(view.sort, legacyIdAliasTarget);
              return {
                ...view,
                ...(filter !== undefined ? { filter } : {}),
                ...(sort !== undefined ? { sort } : {}),
              };
            }),
          }
        : undefined;

      const colDirPrefix = `${getArchiveCollectionDir(colManifest.archiveCollectionId)}/`;
      for (const artifactPath of Object.values(colManifest.artifacts)) {
        const safeArtPath = assertSafeArchivePath(artifactPath);
        if (!safeArtPath.startsWith(colDirPrefix)) {
          throw createLoadError(
            `Artifact path "${safeArtPath}" is outside collection directory "${colDirPrefix}".`
          );
        }
        if (safeArtPath === paths.layout || safeArtPath === paths.views) continue;
        if (source.hasEntry(safeArtPath)) {
          const artBytes = await source.readBytes(safeArtPath);
          await checkBytes(safeArtPath, artBytes);
        } else {
          const expected = Object.hasOwn(checksums.entries, safeArtPath)
            ? checksums.entries[safeArtPath]
            : undefined;
          mismatches.push({
            path: safeArtPath,
            reason: 'missing_file',
            ...(expected ? { expectedSha256: expected.sha256, expectedBytes: expected.bytes } : {}),
          });
        }
      }

      if (!source.hasEntry(paths.recordsSqlite)) {
        throw createLoadError(
          `Missing SQLite database for collection ${colManifest.archiveCollectionId}`
        );
      }
      const sqliteBytes = await source.readBytes(paths.recordsSqlite);
      await checkBytes(paths.recordsSqlite, sqliteBytes);

      const reader = await CollectionSqliteReader.open(sqliteBytes, {
        overrideWasmBinary: options.overrideWasmBinary,
        allowLegacySchema: true,
        synthesizedRecordIdFieldCodes: recordIdFieldCodes,
      });

      loadedCollections.push({
        manifest: colManifest,
        schema,
        reader,
        ...(layout !== undefined ? { layout } : {}),
        ...(views !== undefined ? { views } : {}),
        artifacts: { ...colManifest.artifacts },
      });
    }

    const relations = ArchiveRelationsFileSchema.parse({
      formatVersion: ARCHIVE_FORMAT_VERSION,
      relations: legacyRelationsFile.relations.map((rel) =>
        convertIntermediateRelation(
          rel,
          recordIdAliasByCollection,
          hasLiteralUnderscoreIdByCollection
        )
      ),
    }).relations;

    return { manifest, relations, collections: loadedCollections };
  } catch (error) {
    for (const col of loadedCollections) {
      col.reader.close();
    }
    throw error;
  }
};
