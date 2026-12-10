import { z } from 'zod';
import { ARCHIVE_FORMAT_ID } from './constants.ts';
import {
  RelationFilterExprSchema,
  RelationSortClauseSchema,
  SourceFilterMetaSchema,
  SourceQueryMetaSchema,
} from './filter.ts';
import {
  ArchiveCollectionManifestEntrySchema,
  ArchiveManifestSchema,
  ArchiveRelationSchema,
  ArchiveScopeStatusSchema,
  CompatibleFormatVersionSchema,
  RELATION_TYPES,
  RelationCardinalitySchema,
  RelationFieldMappingSchema,
  RelationIncludeStatusSchema,
  RelationTypeSchema,
} from './schema.ts';

/**
 * 旧プロトタイプ形式（`apps/` 構造・`manifest.apps`・kintone 直結）の読み取り互換スキーマ。
 * 新規生成は禁止されており、既存アーカイブの透過閲覧および現行 v1.0.0 形式への移行のみに使用する。
 */

export const LegacyFieldOptionSchema = z.looseObject({
  label: z.string(),
  index: z.number().optional(),
});

export const LegacyLookupMetaSchema = z.looseObject({
  relatedAppId: z.string(),
  relatedAppCode: z.string().optional(),
  relatedKeyField: z.string(),
  fieldMappings: z
    .array(
      z.looseObject({
        field: z.string(),
        relatedField: z.string(),
      })
    )
    .optional(),
});

export const LegacyReferenceTableMetaSchema = z.looseObject({
  relatedAppId: z.string(),
  conditionField: z.string(),
  relatedConditionField: z.string(),
  filterCond: z.string().optional(),
  displayFields: z.array(z.string()).optional(),
  sort: z.string().optional(),
});

export const LegacySubtableFieldSchema = z.looseObject({
  code: z.string().min(1),
  label: z.string(),
  type: z.string(),
  required: z.boolean().optional(),
  unique: z.boolean().optional(),
  options: z.array(LegacyFieldOptionSchema).optional(),
  lookup: LegacyLookupMetaSchema.optional(),
});
export type LegacySubtableField = z.infer<typeof LegacySubtableFieldSchema>;

export const LegacyFieldSchema = LegacySubtableFieldSchema.extend({
  subtableFields: z.array(LegacySubtableFieldSchema).optional(),
  referenceTable: LegacyReferenceTableMetaSchema.optional(),
});
export type LegacyField = z.infer<typeof LegacyFieldSchema>;

export const LegacyAppSchemaFileSchema = z.looseObject({
  formatVersion: CompatibleFormatVersionSchema,
  archiveAppId: z.string().min(1),
  sourceSystem: z.string().min(1),
  sourceAppId: z.string().min(1),
  guestSpaceId: z.string().nullable().optional().default(null),
  name: z.string(),
  description: z.string().optional(),
  revision: z.string().nullable(),
  fields: z.array(LegacyFieldSchema),
  sourceMeta: z.record(z.string(), z.unknown()).optional(),
});
export type LegacyAppSchemaFile = z.infer<typeof LegacyAppSchemaFileSchema>;

export const LegacyRelationSchema = z.looseObject({
  id: z.string().min(1),
  type: z.enum(['lookup', 'relatedRecords', 'appAction']),
  source: z.looseObject({
    appId: z.string().min(1),
    fieldCode: z.string().min(1),
    subtableCode: z.string().optional(),
  }),
  target: z.looseObject({
    sourceSystemId: z.string().min(1),
    sourceAppId: z.string().min(1),
    guestSpaceId: z.string().nullable().optional(),
    fieldCode: z.string().optional(),
  }),
  sourceJoinFieldCode: z.string().optional(),
  targetArchiveAppId: z.string().nullable(),
  status: RelationIncludeStatusSchema,
  filter: z.string().optional(),
  sort: z.string().optional(),
  displayFields: z.array(z.string()).optional(),
  rawDefinition: z.unknown().optional(),
});
export type LegacyRelation = z.infer<typeof LegacyRelationSchema>;

export const LegacyRelationsFileSchema = z.looseObject({
  formatVersion: CompatibleFormatVersionSchema,
  relations: z.array(LegacyRelationSchema),
});
export type LegacyRelationsFile = z.infer<typeof LegacyRelationsFileSchema>;

export const LegacyErrorEntrySchema = z.looseObject({
  scope: z.enum(['discovery', 'app', 'record', 'attachment', 'archive']),
  sourceAppId: z.string().optional(),
  archiveAppId: z.string().optional(),
  recordId: z.string().optional(),
  fileKey: z.string().optional(),
  fileName: z.string().optional(),
  code: z.string().optional(),
  message: z.string(),
});

export const LegacyAppManifestEntrySchema = z.looseObject({
  archiveAppId: z.string().min(1),
  sourceAppId: z.string().min(1),
  guestSpaceId: z.string().nullable().optional().default(null),
  appName: z.string(),
  isRoot: z.boolean(),
  isAppAdmin: z.boolean().optional(),
  queryCondition: z.string().nullable(),
  includeAttachments: z.boolean(),
  startedAt: z.string(),
  finishedAt: z.string(),
  expectedRecordCount: z.number().int().nonnegative().nullable(),
  exportedRecordCount: z.number().int().nonnegative(),
  attachmentCount: z.number().int().nonnegative(),
  attachmentSavedCount: z.number().int().nonnegative(),
  attachmentFailedCount: z.number().int().nonnegative(),
  attachmentTotalBytes: z.number().int().nonnegative(),
  schemaRevision: z.string().nullable(),
  includedArtifacts: z
    .looseObject({
      layout: z.boolean().optional(),
      views: z.boolean().optional(),
      appSettings: z.boolean().optional(),
      actions: z.boolean().optional(),
    })
    .optional(),
  status: ArchiveScopeStatusSchema,
  warnings: z.array(z.string()),
  sourceMeta: z.record(z.string(), z.unknown()).optional(),
});

export const LegacyExcludedAppSchema = z.looseObject({
  sourceAppId: z.string().min(1),
  guestSpaceId: z.string().nullable().optional().default(null),
  appName: z.string().nullable(),
  reason: z.string().min(1),
  referencedBy: z.array(
    z.looseObject({
      sourceAppId: z.string().min(1),
      relationType: z.string().min(1),
      fieldCode: z.string().min(1),
    })
  ),
});

export const LegacyManifestSchema = z.looseObject({
  formatVersion: CompatibleFormatVersionSchema,
  archiveId: z.string().min(1),
  generator: z.looseObject({
    name: z.string().min(1),
    version: z.string().min(1),
  }),
  createdAt: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  timezone: z.string().min(1),
  source: z.looseObject({
    system: z.string().min(1),
    sourceSystemId: z.string().min(1),
    origin: z.string(),
    guestSpaceId: z.string().nullable().optional().default(null),
    executedBy: z.looseObject({
      code: z.string(),
      name: z.string(),
    }),
    sourceMeta: z.record(z.string(), z.unknown()).optional(),
  }),
  rootArchiveAppId: z.string().nullable().optional(),
  apps: z.array(LegacyAppManifestEntrySchema),
  excludedApps: z.array(LegacyExcludedAppSchema),
  status: ArchiveScopeStatusSchema,
  warnings: z.array(z.string()),
  knownLimitations: z.array(z.string()),
  errors: z.array(LegacyErrorEntrySchema),
});
export type LegacyManifest = z.infer<typeof LegacyManifestSchema>;

/**
 * `manifest.json` が旧プロトタイプ形式（`apps/` 構造）であるかを判定する。
 */
export const isLegacyAppsManifest = (rawManifest: Record<string, unknown>): boolean =>
  Array.isArray(rawManifest.apps) && !Array.isArray(rawManifest.collections);

export const getLegacyAppDir = (archiveAppId: string): string => `apps/${archiveAppId}`;

// --- 中間版 v1.0.0（`collections/` 構造・旧 `queryCondition` / 単一 `target` リレーション・`data-archive@2.0.0` 等） ---

export const LegacyCollectionsManifestEntrySchema = ArchiveCollectionManifestEntrySchema.omit({
  sourceQuery: true,
}).extend({
  sourceQuery: SourceQueryMetaSchema.nullable().optional(),
  queryCondition: z.string().nullable().optional().default(null),
});
export type LegacyCollectionsManifestEntry = z.infer<typeof LegacyCollectionsManifestEntrySchema>;

export const LegacyCollectionsManifestSchema = ArchiveManifestSchema.omit({
  collections: true,
}).extend({
  collections: z.array(LegacyCollectionsManifestEntrySchema),
});
export type LegacyCollectionsManifest = z.infer<typeof LegacyCollectionsManifestSchema>;

export const LegacyCollectionsSingleTargetRelationSchema = z.looseObject({
  id: z.string().min(1),
  type: RelationTypeSchema,
  cardinality: RelationCardinalitySchema.optional(),
  source: z.looseObject({
    collectionId: z.string().min(1),
    fieldCode: z.string().min(1),
    subtableCode: z.string().optional(),
  }),
  target: z.looseObject({
    sourceSystem: z.string().min(1).optional(),
    sourceSystemId: z.string().min(1),
    sourceCollectionId: z.string().min(1),
    namespace: z.string().nullable().optional(),
    fieldCode: z.string().optional(),
  }),
  sourceJoinFieldCode: z.string().optional(),
  targetArchiveCollectionId: z.string().nullable(),
  status: RelationIncludeStatusSchema,
  fieldMappings: z.array(RelationFieldMappingSchema).optional(),
  filter: RelationFilterExprSchema.optional(),
  sourceFilter: SourceFilterMetaSchema.optional(),
  sort: z.array(RelationSortClauseSchema).optional(),
  displayFields: z.array(z.string()).optional(),
  rawDefinition: z.unknown().optional(),
});
export type LegacyCollectionsSingleTargetRelation = z.infer<
  typeof LegacyCollectionsSingleTargetRelationSchema
>;

export const LegacyCollectionsRelationsFileSchema = z.looseObject({
  formatVersion: CompatibleFormatVersionSchema,
  relations: z.array(z.union([ArchiveRelationSchema, LegacyCollectionsSingleTargetRelationSchema])),
});
export type LegacyCollectionsRelationsFile = z.infer<typeof LegacyCollectionsRelationsFileSchema>;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const KNOWN_LEGACY_RELATION_TYPES = new Set<string>(RELATION_TYPES);

/**
 * `manifest.json` / `relations.json` が中間版 v1.0.0（`collections/` 構造かつ旧 `queryCondition` または
 * 旧単一 `target` リレーション形式）であるかを判定する。
 *
 * 正本 v1.0.0 で導入された `format: "herita-archive"` または `collections[*].sourceQuery` を持つ
 * アーカイブは正本として厳格検証させるため `false` を返す。
 */
export const isLegacyCollectionsArchive = (
  rawManifest: Record<string, unknown>,
  rawRelations: unknown
): boolean => {
  if (isLegacyAppsManifest(rawManifest)) return false;
  if (rawManifest.format === ARCHIVE_FORMAT_ID) return false;

  if (Array.isArray(rawManifest.collections)) {
    for (const col of rawManifest.collections) {
      if (isPlainObject(col) && 'sourceQuery' in col) {
        return false;
      }
    }
    for (const col of rawManifest.collections) {
      if (isPlainObject(col) && 'queryCondition' in col) {
        return true;
      }
    }
  }

  if (isPlainObject(rawRelations) && Array.isArray(rawRelations.relations)) {
    for (const rel of rawRelations.relations) {
      if (!isPlainObject(rel)) continue;
      if (typeof rel.type !== 'string' || !KNOWN_LEGACY_RELATION_TYPES.has(rel.type)) {
        continue;
      }
      if ('target' in rel && !('targets' in rel)) return true;
      if (
        isPlainObject(rel.source) &&
        'collectionId' in rel.source &&
        !('archiveCollectionId' in rel.source)
      ) {
        return true;
      }
    }
  }

  return false;
};
