import {
  ARCHIVE_FORMAT_ID,
  ARCHIVE_FORMAT_VERSION,
  type ArchiveChecksumsFile,
  type ArchiveCollectionManifestEntry,
  type ArchiveErrorEntry,
  type ArchiveManifest,
  ArchiveManifestSchema,
  type ArchiveRelation,
  ArchiveRelationsFileSchema,
  assertSafeArchivePath,
  assertSafeArchiveSegment,
  type CollectionAccessScope,
  type ExcludedCollectionManifestEntry,
  getLegacyAppDir,
  IsoDateTimeSchema,
  isLegacyAppsManifest,
  type LegacyAppSchemaFile,
  LegacyAppSchemaFileSchema,
  LegacyManifestSchema,
  type LegacyRelation,
  LegacyRelationsFileSchema,
  type LegacySubtableField,
  type NormalizedCollectionSchemaFile,
  NormalizedCollectionSchemaFileSchema,
  type NormalizedField,
  type NormalizedFieldOption,
  type NormalizedLayoutFile,
  NormalizedLayoutFileSchema,
  type NormalizedSubtableField,
  type NormalizedViewsFile,
  NormalizedViewsFileSchema,
  normalizeDateTimeForIndex,
  type RelationFieldMapping,
  type RelationKeyRef,
} from '@herita/archive-format';
import {
  convertKintoneLayoutToNormalized,
  convertKintoneViewsToNormalized,
  KINTONE_RECORD_ID_FIELD,
  mapKintoneFieldType,
  parseKintoneFilterToRelationFilter,
  parseKintoneSortToRelationSort,
} from '../adapters/kintone.ts';
import { decodeUtf8 } from '../crypto/checksum.ts';
import type { ArchiveSource } from '../source/archive-source.ts';
import { CollectionSqliteReader } from '../sqlite/sqlite-reader.ts';
import type {
  ChecksumMismatch,
  LoadedArchiveCollection,
  OpenArchiveOptions,
} from './archive-reader.ts';

export { getLegacyAppDir, isLegacyAppsManifest };

const isRecordObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const getLegacyAppFilePaths = (archiveAppId: string) => {
  const dir = getLegacyAppDir(archiveAppId);
  return {
    schema: `${dir}/schema.json`,
    sourceSchema: `${dir}/source-schema.json`,
    layout: `${dir}/layout.json`,
    views: `${dir}/views.json`,
    appSettings: `${dir}/app-settings.json`,
    actions: `${dir}/actions.json`,
    recordsSqlite: `${dir}/records.sqlite`,
    attachmentsDir: `${dir}/attachments`,
  } as const;
};

const ensureIsoDateTime = (raw: string, fallback = '1970-01-01T00:00:00.000Z'): string => {
  const normalized = normalizeDateTimeForIndex(raw);
  if (normalized === null) return fallback;
  const trimmed = raw.trim();
  // 既に有効な RFC 3339 文字列であればミリ秒未満の精度や元オフセットをそのまま保持する
  return IsoDateTimeSchema.safeParse(trimmed).success ? trimmed : normalized;
};

const extractSourcePropertyMap = (sourceSchema: unknown): Map<string, Record<string, unknown>> => {
  const map = new Map<string, Record<string, unknown>>();
  if (!isRecordObject(sourceSchema)) return map;
  const props = isRecordObject(sourceSchema.properties) ? sourceSchema.properties : sourceSchema;
  for (const [key, value] of Object.entries(props)) {
    if (!isRecordObject(value)) continue;
    const code = typeof value.code === 'string' && value.code.length > 0 ? value.code : key;
    map.set(code, value);
    if (isRecordObject(value.fields)) {
      for (const [subKey, subVal] of Object.entries(value.fields)) {
        if (!isRecordObject(subVal)) continue;
        const subCode =
          typeof subVal.code === 'string' && subVal.code.length > 0 ? subVal.code : subKey;
        map.set(`${code}.${subCode}`, subVal);
      }
    }
  }
  return map;
};

const convertLegacyOptions = (
  options: readonly { label: string; index?: number }[] | undefined
): NormalizedFieldOption[] | undefined => {
  if (!options || options.length === 0) return undefined;
  return options.map((opt) => ({
    value: opt.label,
    label: opt.label,
    ...(opt.index !== undefined ? { index: opt.index } : {}),
  }));
};

const convertLegacyField = (
  field: LegacySubtableField,
  sourceProp?: Record<string, unknown>
): NormalizedSubtableField => {
  const baseType = mapKintoneFieldType(field.type, {
    format: typeof sourceProp?.format === 'string' ? sourceProp.format : undefined,
    protocol: typeof sourceProp?.protocol === 'string' ? sourceProp.protocol : undefined,
  });
  const type = field.lookup ? 'reference' : baseType;
  const isComputed = field.type === 'CALC' || sourceProp?.autoCalc === true;
  const options = convertLegacyOptions(field.options);

  const scale =
    typeof sourceProp?.displayScale === 'string' && sourceProp.displayScale !== ''
      ? Number(sourceProp.displayScale)
      : Number.NaN;
  const unit =
    typeof sourceProp?.unit === 'string' && sourceProp.unit.length > 0
      ? sourceProp.unit
      : undefined;
  const unitPosition = sourceProp?.unitPosition === 'BEFORE' ? 'before' : 'after';

  return {
    code: field.code,
    label: field.label,
    type,
    sourceType: field.type,
    ...(field.required !== undefined ? { required: field.required } : {}),
    ...(field.unique !== undefined ? { unique: field.unique } : {}),
    ...(isComputed ? { computed: true } : {}),
    ...(options ? { options } : {}),
    ...(type === 'number' && Number.isInteger(scale) && scale >= 0 ? { scale } : {}),
    ...(type === 'number' && unit ? { unit, unitPosition } : {}),
  };
};

type LegacyRelationHints = {
  lookupKeyFields: Map<string, string>;
  lookupMappings: Map<string, RelationFieldMapping[]>;
  referenceTables: Map<string, { conditionField: string; relatedConditionField: string }>;
};

const convertLegacyAppSchema = (
  legacy: LegacyAppSchemaFile,
  sourceSystemId: string,
  sourceSchema: unknown
): { schema: NormalizedCollectionSchemaFile; hints: LegacyRelationHints } => {
  const sourceProps = extractSourcePropertyMap(sourceSchema);
  const fields: NormalizedField[] = [];
  let displayKeyFieldCode: string | null = null;
  const lookupKeyFields = new Map<string, string>();
  const lookupMappings = new Map<string, RelationFieldMapping[]>();
  const referenceTables = new Map<
    string,
    { conditionField: string; relatedConditionField: string }
  >();

  const recordLookupHint = (
    key: string,
    lookup:
      | {
          relatedKeyField?: string;
          fieldMappings?: readonly { field: string; relatedField: string }[];
        }
      | undefined
  ) => {
    if (!lookup) return;
    if (lookup.relatedKeyField && lookup.relatedKeyField.length > 0) {
      lookupKeyFields.set(key, lookup.relatedKeyField);
    }
    if (lookup.fieldMappings && lookup.fieldMappings.length > 0) {
      lookupMappings.set(
        key,
        lookup.fieldMappings.map((m) => ({
          sourceFieldCode: m.field,
          targetFieldCode: m.relatedField,
        }))
      );
    }
  };

  for (const field of legacy.fields) {
    if (
      field.type === 'GROUP' ||
      field.type === 'LABEL' ||
      field.type === 'SPACER' ||
      field.type === 'HR'
    ) {
      continue;
    }
    const base = convertLegacyField(field, sourceProps.get(field.code));
    recordLookupHint(field.code, field.lookup);
    if (field.referenceTable) {
      referenceTables.set(field.code, {
        conditionField: field.referenceTable.conditionField,
        relatedConditionField: field.referenceTable.relatedConditionField,
      });
    }
    if (field.type === 'RECORD_NUMBER') {
      displayKeyFieldCode = field.code;
    }

    const subtableFields = field.subtableFields?.map((sf) => {
      recordLookupHint(`${field.code}:${sf.code}`, sf.lookup);
      return convertLegacyField(sf, sourceProps.get(`${field.code}.${sf.code}`));
    });

    fields.push({
      ...base,
      ...(subtableFields && subtableFields.length > 0 ? { subtableFields } : {}),
    });
  }

  if (!fields.some((f) => f.type === 'record_id')) {
    fields.unshift(KINTONE_RECORD_ID_FIELD);
  }

  const schema = NormalizedCollectionSchemaFileSchema.parse({
    formatVersion: ARCHIVE_FORMAT_VERSION,
    archiveCollectionId: legacy.archiveAppId,
    sourceSystem: legacy.sourceSystem,
    sourceSystemId,
    sourceCollectionId: legacy.sourceAppId,
    namespace: legacy.guestSpaceId ?? null,
    name: legacy.name,
    ...(legacy.description !== undefined ? { description: legacy.description } : {}),
    revision: legacy.revision,
    displayKeyFieldCode,
    fields,
    ...(legacy.sourceMeta ? { sourceMeta: legacy.sourceMeta } : {}),
  });

  return { schema, hints: { lookupKeyFields, lookupMappings, referenceTables } };
};

const toLegacyKeyRef = (fieldCode: string | undefined): RelationKeyRef | undefined => {
  if (!fieldCode || fieldCode.length === 0) {
    return undefined;
  }
  if (fieldCode === '$id' || fieldCode === '__ID__') {
    return { kind: 'record_id' };
  }
  return { kind: 'field', fieldCode };
};

const extractFieldMappingsFromRaw = (rawDef: unknown): RelationFieldMapping[] | undefined => {
  if (!isRecordObject(rawDef)) return undefined;
  const rawMappings = Array.isArray(rawDef.fieldMappings) ? rawDef.fieldMappings : undefined;
  if (!rawMappings || rawMappings.length === 0) return undefined;
  const mappings: RelationFieldMapping[] = [];
  for (const item of rawMappings) {
    if (!isRecordObject(item)) continue;
    const src =
      typeof item.field === 'string'
        ? item.field
        : typeof item.sourceFieldCode === 'string'
          ? item.sourceFieldCode
          : '';
    const dst =
      typeof item.relatedField === 'string'
        ? item.relatedField
        : typeof item.targetFieldCode === 'string'
          ? item.targetFieldCode
          : '';
    if (src && dst) {
      mappings.push({ sourceFieldCode: src, targetFieldCode: dst });
    }
  }
  return mappings.length > 0 ? mappings : undefined;
};

const convertLegacyRelations = (
  legacyRelations: readonly LegacyRelation[],
  sourceSystem: string,
  hintsByAppId: ReadonlyMap<string, LegacyRelationHints>
): ArchiveRelation[] => {
  const converted = legacyRelations.map((rel) => {
    const hints = hintsByAppId.get(rel.source.appId);
    const type = rel.type === 'appAction' ? 'action' : rel.type;
    const baseTarget = {
      sourceSystem,
      sourceSystemId: rel.target.sourceSystemId,
      sourceCollectionId: rel.target.sourceAppId,
      namespace: rel.target.guestSpaceId ?? null,
      archiveCollectionId: rel.status === 'included' ? rel.targetArchiveAppId : null,
      status: rel.status,
    };

    if (type === 'lookup') {
      const lookupKey = rel.source.subtableCode
        ? `${rel.source.subtableCode}:${rel.source.fieldCode}`
        : rel.source.fieldCode;
      const targetKeyField = rel.target.fieldCode ?? hints?.lookupKeyFields.get(lookupKey);
      const targetKey = toLegacyKeyRef(targetKeyField);
      const fieldMappings =
        hints?.lookupMappings.get(lookupKey) ?? extractFieldMappingsFromRaw(rel.rawDefinition);
      return {
        id: rel.id,
        type: 'lookup' as const,
        cardinality: 'one' as const,
        source: {
          archiveCollectionId: rel.source.appId,
          fieldCode: rel.source.fieldCode,
          ...(rel.source.subtableCode ? { subtableCode: rel.source.subtableCode } : {}),
        },
        targets: [
          {
            ...baseTarget,
            ...(targetKey ? { key: targetKey } : {}),
          },
        ],
        ...(fieldMappings && fieldMappings.length > 0 ? { fieldMappings } : {}),
        ...(rel.rawDefinition !== undefined ? { rawDefinition: rel.rawDefinition } : {}),
      };
    }

    if (type === 'relatedRecords') {
      const refHint = hints?.referenceTables.get(rel.source.fieldCode);
      const sourceKey = toLegacyKeyRef(rel.sourceJoinFieldCode ?? refHint?.conditionField);
      const targetKey = toLegacyKeyRef(rel.target.fieldCode ?? refHint?.relatedConditionField);
      const parsedFilter = rel.filter ? parseKintoneFilterToRelationFilter(rel.filter) : undefined;
      const parsedSort = rel.sort ? parseKintoneSortToRelationSort(rel.sort) : undefined;
      return {
        id: rel.id,
        type: 'relatedRecords' as const,
        source: {
          archiveCollectionId: rel.source.appId,
          fieldCode: rel.source.fieldCode,
        },
        targets: [baseTarget],
        ...(sourceKey && targetKey ? { join: [{ sourceKey, targetKey }] } : {}),
        ...(parsedFilter?.filter ? { filter: parsedFilter.filter } : {}),
        ...(parsedFilter?.sourceFilter ? { sourceFilter: parsedFilter.sourceFilter } : {}),
        ...(parsedSort && parsedSort.length > 0 ? { sort: parsedSort } : {}),
        ...(rel.displayFields ? { displayFields: rel.displayFields } : {}),
        ...(rel.rawDefinition !== undefined ? { rawDefinition: rel.rawDefinition } : {}),
      };
    }

    return {
      id: rel.id,
      type: 'action' as const,
      source: {
        archiveCollectionId: rel.source.appId,
        fieldCode: rel.source.fieldCode,
      },
      targets: [baseTarget],
      ...(rel.rawDefinition !== undefined ? { rawDefinition: rel.rawDefinition } : {}),
    };
  });

  return ArchiveRelationsFileSchema.parse({
    formatVersion: ARCHIVE_FORMAT_VERSION,
    relations: converted,
  }).relations;
};

const readAndVerifyOptionalJson = async (
  source: ArchiveSource,
  path: string,
  checksums: ArchiveChecksumsFile,
  mismatches: ChecksumMismatch[],
  warnings: string[],
  checkBytes: (path: string, bytes: Uint8Array) => Promise<void>
): Promise<{ exists: boolean; data: unknown | undefined }> => {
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
    return { exists: false, data: undefined };
  }
  const rawBytes = await source.readBytes(path);
  await checkBytes(path, rawBytes);
  try {
    return { exists: true, data: JSON.parse(decodeUtf8(rawBytes)) };
  } catch (error) {
    warnings.push(
      `Optional file "${path}" could not be parsed as JSON and was ignored: ${error instanceof Error ? error.message : String(error)}`
    );
    return { exists: true, data: undefined };
  }
};

export type LegacyArchiveLoadResult = {
  manifest: ArchiveManifest;
  relations: ArchiveRelation[];
  collections: LoadedArchiveCollection[];
};

/**
 * 旧プロトタイプ形式（`apps/` 構造）のアーカイブを現行 v1.0.0 モデルへ透過的に読み込む。
 * 元ファイル・チェックサム検証は一切改変せず、そのまま読み取り専用で利用できる。
 */
export const loadLegacyAppsArchive = async (params: {
  source: ArchiveSource;
  rawManifest: unknown;
  rawRelations: unknown;
  checksums: ArchiveChecksumsFile;
  mismatches: ChecksumMismatch[];
  warnings?: string[];
  checkBytes: (path: string, bytes: Uint8Array) => Promise<void>;
  options: OpenArchiveOptions;
  createLoadError: (message: string) => Error;
}): Promise<LegacyArchiveLoadResult> => {
  const {
    source,
    rawManifest,
    rawRelations,
    checksums,
    mismatches,
    checkBytes,
    options,
    createLoadError,
  } = params;
  const warnings = params.warnings ?? [];

  const legacyManifest = LegacyManifestSchema.parse(rawManifest);
  const legacyRelationsFile = LegacyRelationsFileSchema.parse(rawRelations);

  const loadedCollections: LoadedArchiveCollection[] = [];
  const collectionManifests: ArchiveCollectionManifestEntry[] = [];
  const hintsByAppId = new Map<string, LegacyRelationHints>();
  const seenAppIds = new Set<string>();

  try {
    for (const app of legacyManifest.apps) {
      assertSafeArchiveSegment(app.archiveAppId);
      if (seenAppIds.has(app.archiveAppId)) {
        throw createLoadError(
          `Duplicate archiveAppId in legacy manifest.json: ${app.archiveAppId}`
        );
      }
      seenAppIds.add(app.archiveAppId);

      const paths = getLegacyAppFilePaths(app.archiveAppId);
      assertSafeArchivePath(paths.schema);
      assertSafeArchivePath(paths.recordsSqlite);

      if (!source.hasEntry(paths.schema)) {
        throw createLoadError(`Required legacy archive file is missing: ${paths.schema}`);
      }
      const schemaRawBytes = await source.readBytes(paths.schema);
      await checkBytes(paths.schema, schemaRawBytes);
      let schemaRawJson: unknown;
      try {
        schemaRawJson = JSON.parse(decodeUtf8(schemaRawBytes));
      } catch (error) {
        throw createLoadError(
          `Failed to parse JSON "${paths.schema}": ${error instanceof Error ? error.message : String(error)}`
        );
      }
      const legacySchema = LegacyAppSchemaFileSchema.parse(schemaRawJson);

      const sourceSchemaResult = await readAndVerifyOptionalJson(
        source,
        paths.sourceSchema,
        checksums,
        mismatches,
        warnings,
        checkBytes
      );

      const { schema, hints } = convertLegacyAppSchema(
        legacySchema,
        legacyManifest.source.sourceSystemId,
        sourceSchemaResult.data
      );
      hintsByAppId.set(app.archiveAppId, hints);

      const artifacts: Record<string, string> = {};

      const layoutRes = await readAndVerifyOptionalJson(
        source,
        paths.layout,
        checksums,
        mismatches,
        warnings,
        checkBytes
      );
      let layout: NormalizedLayoutFile | undefined;
      if (layoutRes.exists) {
        artifacts.layout = paths.layout;
        if (layoutRes.data !== undefined) {
          const alreadyNormalized = NormalizedLayoutFileSchema.safeParse(layoutRes.data);
          layout = alreadyNormalized.success
            ? alreadyNormalized.data
            : convertKintoneLayoutToNormalized(app.archiveAppId, layoutRes.data, schema.fields, {
                sourceSchema: sourceSchemaResult.data,
              });
        }
      }

      const viewsRes = await readAndVerifyOptionalJson(
        source,
        paths.views,
        checksums,
        mismatches,
        warnings,
        checkBytes
      );
      let views: NormalizedViewsFile | undefined;
      if (viewsRes.exists) {
        artifacts.views = paths.views;
        if (viewsRes.data !== undefined) {
          const alreadyNormalized = NormalizedViewsFileSchema.safeParse(viewsRes.data);
          views = alreadyNormalized.success
            ? alreadyNormalized.data
            : convertKintoneViewsToNormalized(app.archiveAppId, viewsRes.data, schema.fields);
        }
      }

      const appSettingsRes = await readAndVerifyOptionalJson(
        source,
        paths.appSettings,
        checksums,
        mismatches,
        warnings,
        checkBytes
      );
      if (appSettingsRes.exists) {
        artifacts.appSettings = paths.appSettings;
      }

      const actionsRes = await readAndVerifyOptionalJson(
        source,
        paths.actions,
        checksums,
        mismatches,
        warnings,
        checkBytes
      );
      if (actionsRes.exists) {
        artifacts.actions = paths.actions;
      }

      if (!source.hasEntry(paths.recordsSqlite)) {
        throw createLoadError(`Missing SQLite database for legacy app ${app.archiveAppId}`);
      }
      const sqliteBytes = await source.readBytes(paths.recordsSqlite);
      await checkBytes(paths.recordsSqlite, sqliteBytes);

      const reader = await CollectionSqliteReader.open(sqliteBytes, {
        overrideWasmBinary: options.overrideWasmBinary,
        allowLegacySchema: true,
      });

      const accessScope: CollectionAccessScope =
        app.isAppAdmin === true ? 'full' : app.isAppAdmin === false ? 'scoped' : 'unknown';

      const colManifest: ArchiveCollectionManifestEntry = {
        archiveCollectionId: app.archiveAppId,
        sourceSystemId: legacyManifest.source.sourceSystemId,
        sourceCollectionId: app.sourceAppId,
        namespace: app.guestSpaceId ?? null,
        name: app.appName,
        isRoot: app.isRoot,
        accessScope,
        sourceQuery:
          app.queryCondition && app.queryCondition.trim().length > 0
            ? { dialect: legacyManifest.source.system, expression: app.queryCondition }
            : null,
        includeAttachments: app.includeAttachments,
        startedAt: ensureIsoDateTime(app.startedAt),
        finishedAt: ensureIsoDateTime(app.finishedAt),
        expectedRecordCount: app.expectedRecordCount,
        exportedRecordCount: app.exportedRecordCount,
        attachmentCount: app.attachmentCount,
        attachmentSavedCount: app.attachmentSavedCount,
        attachmentFailedCount: app.attachmentFailedCount,
        attachmentTotalBytes: app.attachmentTotalBytes,
        schemaRevision: app.schemaRevision,
        artifacts,
        status: app.status,
        warnings: [...app.warnings],
        ...(app.sourceMeta ? { sourceMeta: app.sourceMeta } : {}),
      };
      collectionManifests.push(colManifest);

      loadedCollections.push({
        manifest: colManifest,
        schema,
        reader,
        ...(layout !== undefined ? { layout } : {}),
        ...(views !== undefined ? { views } : {}),
        artifacts,
      });
    }
  } catch (error) {
    for (const col of loadedCollections) {
      col.reader.close();
    }
    throw error;
  }

  const excludedCollections: ExcludedCollectionManifestEntry[] = legacyManifest.excludedApps.map(
    (ex) => ({
      sourceSystemId: legacyManifest.source.sourceSystemId,
      sourceCollectionId: ex.sourceAppId,
      namespace: ex.guestSpaceId ?? null,
      name: ex.appName,
      reason: ex.reason,
      referencedBy: ex.referencedBy.map((ref) => ({
        sourceCollectionId: ref.sourceAppId,
        relationType: ref.relationType === 'appAction' ? 'action' : ref.relationType,
        fieldCode: ref.fieldCode,
      })),
    })
  );

  const errors: ArchiveErrorEntry[] = legacyManifest.errors.map((err) => ({
    scope: err.scope === 'app' ? 'collection' : err.scope,
    ...(err.sourceAppId !== undefined ? { sourceCollectionId: err.sourceAppId } : {}),
    ...(err.archiveAppId !== undefined ? { archiveCollectionId: err.archiveAppId } : {}),
    ...(err.recordId !== undefined ? { recordId: err.recordId } : {}),
    ...(err.fileKey !== undefined ? { sourceFileId: err.fileKey } : {}),
    ...(err.fileName !== undefined ? { fileName: err.fileName } : {}),
    ...(err.code !== undefined ? { code: err.code } : {}),
    message: err.message,
  }));

  const manifest = ArchiveManifestSchema.parse({
    format: ARCHIVE_FORMAT_ID,
    formatVersion: ARCHIVE_FORMAT_VERSION,
    archiveId: legacyManifest.archiveId,
    generator: legacyManifest.generator,
    createdAt: ensureIsoDateTime(legacyManifest.createdAt),
    startedAt: ensureIsoDateTime(legacyManifest.startedAt),
    finishedAt: ensureIsoDateTime(legacyManifest.finishedAt),
    timezone: legacyManifest.timezone,
    source: {
      system: legacyManifest.source.system,
      sourceSystemId: legacyManifest.source.sourceSystemId,
      origin: legacyManifest.source.origin,
      namespace: legacyManifest.source.guestSpaceId ?? null,
      executedBy: {
        id: legacyManifest.source.executedBy.code || legacyManifest.source.executedBy.name,
        code: legacyManifest.source.executedBy.code,
        name: legacyManifest.source.executedBy.name,
      },
      ...(legacyManifest.source.sourceMeta ? { sourceMeta: legacyManifest.source.sourceMeta } : {}),
    },
    rootArchiveCollectionId: legacyManifest.rootArchiveAppId ?? null,
    collections: collectionManifests,
    excludedCollections,
    status: legacyManifest.status,
    warnings: [...legacyManifest.warnings],
    knownLimitations: [...legacyManifest.knownLimitations],
    errors,
  });

  const relations = convertLegacyRelations(
    legacyRelationsFile.relations,
    legacyManifest.source.system,
    hintsByAppId
  );

  return {
    manifest,
    relations,
    collections: loadedCollections,
  };
};
