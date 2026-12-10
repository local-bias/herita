import { z } from 'zod';
import { RELATION_FILTER_OPS } from './filter.ts';
import {
  ArchiveChecksumsFileSchema,
  ArchiveManifestSchema,
  ArchiveRelationsFileSchema,
  LAYOUT_SECTION_KINDS,
  NormalizedCollectionSchemaFileSchema,
  NormalizedLayoutFileSchema,
  NormalizedViewsFileSchema,
  RELATION_TYPES,
} from './schema.ts';
import { SUBTABLE_DISALLOWED_FIELD_TYPES } from './writer-rules.ts';

export type ArchiveJsonSchemas = {
  manifest: Record<string, unknown>;
  relations: Record<string, unknown>;
  schema: Record<string, unknown>;
  layout: Record<string, unknown>;
  views: Record<string, unknown>;
  checksums: Record<string, unknown>;
};

const JSON_SCHEMA_OPTIONS = {
  io: 'input',
  unrepresentable: 'any',
} as const;

const KNOWN_KEY_KINDS = ['record_id', 'field'] as const;

type JsonObj = Record<string, unknown>;

const isObj = (value: unknown): value is JsonObj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Zod `.refine()` で表現している「未知タグのみ受理（既知タグの不正形状は拒否）」を
 * JSON Schema Draft 2020-12 の `not: { enum: [...] }` として明示的に付与する。
 */
const applyNotEnumToFallbackBranch = (
  branches: unknown[],
  tagField: string,
  knownValues: readonly string[]
): void => {
  for (const branch of branches) {
    if (!isObj(branch) || !isObj(branch.properties)) continue;
    const propKeys = Object.keys(branch.properties);
    if (propKeys.length !== 1 || propKeys[0] !== tagField) continue;
    const tagProp = branch.properties[tagField];
    if (!isObj(tagProp) || tagProp.const !== undefined || tagProp.enum !== undefined) continue;
    tagProp.not = { enum: [...knownValues] };
  }
};

const replaceRefRecursively = (node: unknown, fromRef: string, toRef: string): void => {
  if (Array.isArray(node)) {
    for (const item of node) replaceRefRecursively(item, fromRef, toRef);
    return;
  }
  if (!isObj(node)) return;
  if (node.$ref === fromRef) {
    node.$ref = toRef;
  }
  for (const value of Object.values(node)) {
    replaceRefRecursively(value, fromRef, toRef);
  }
};

const normalizeFilterDef = (root: JsonObj): void => {
  if (!isObj(root.$defs)) return;
  const defs = root.$defs;
  const filterSchema = defs.__schema0;
  if (!isObj(filterSchema)) return;

  if (Array.isArray(filterSchema.anyOf)) {
    applyNotEnumToFallbackBranch(filterSchema.anyOf, 'op', RELATION_FILTER_OPS);
  }
  defs.FilterExpr = filterSchema;
  delete defs.__schema0;
  replaceRefRecursively(root, '#/$defs/__schema0', '#/$defs/FilterExpr');
};

const normalizeLayoutSchema = (root: JsonObj): JsonObj => {
  const props = isObj(root.properties) ? root.properties : null;
  const sections = props && isObj(props.sections) ? props.sections : null;
  const items = sections && isObj(sections.items) ? sections.items : null;
  if (items && Array.isArray(items.anyOf)) {
    applyNotEnumToFallbackBranch(items.anyOf, 'kind', LAYOUT_SECTION_KINDS);
  }
  return root;
};

const normalizeRelationsSchema = (root: JsonObj): JsonObj => {
  normalizeFilterDef(root);

  const props = isObj(root.properties) ? root.properties : null;
  const relations = props && isObj(props.relations) ? props.relations : null;
  const relItems = relations && isObj(relations.items) ? relations.items : null;
  if (!relItems) return root;

  let mainRelationObj: JsonObj | null = null;
  if (Array.isArray(relItems.anyOf)) {
    for (const branch of relItems.anyOf) {
      if (!isObj(branch) || !isObj(branch.properties)) continue;
      if ('targets' in branch.properties) {
        mainRelationObj = branch;
      } else if (isObj(branch.properties.type) && !('targets' in branch.properties)) {
        branch.properties.type.not = { enum: [...RELATION_TYPES] };
      }
    }
  } else if (isObj(relItems.properties)) {
    mainRelationObj = relItems;
  }

  const relProps =
    mainRelationObj && isObj(mainRelationObj.properties) ? mainRelationObj.properties : null;
  if (!relProps) return root;

  const targets = isObj(relProps.targets) ? relProps.targets : null;
  const targetItems = targets && isObj(targets.items) ? targets.items : null;
  const targetProps = targetItems && isObj(targetItems.properties) ? targetItems.properties : null;

  const join = isObj(relProps.join) ? relProps.join : null;
  const joinItems = join && isObj(join.items) ? join.items : null;
  const joinProps = joinItems && isObj(joinItems.properties) ? joinItems.properties : null;

  const keySchema = targetProps && isObj(targetProps.key) ? targetProps.key : null;
  if (keySchema && Array.isArray(keySchema.anyOf)) {
    applyNotEnumToFallbackBranch(keySchema.anyOf, 'kind', KNOWN_KEY_KINDS);
    const defs: JsonObj = isObj(root.$defs) ? root.$defs : {};
    root.$defs = defs;
    defs.RelationKeyRef = keySchema;
    const keyRef = { $ref: '#/$defs/RelationKeyRef' };
    if (targetProps) targetProps.key = keyRef;
    if (joinProps) {
      if (joinProps.sourceKey !== undefined) joinProps.sourceKey = { ...keyRef };
      if (joinProps.targetKey !== undefined) joinProps.targetKey = { ...keyRef };
    }
  }
  return root;
};

const normalizeViewsSchema = (root: JsonObj): JsonObj => {
  normalizeFilterDef(root);
  return root;
};

const isUnknownTagFallbackBranch = (branch: unknown): boolean => {
  if (!isObj(branch) || !isObj(branch.properties)) return false;
  return Object.values(branch.properties).some((prop) => isObj(prop) && isObj(prop.not));
};

/**
 * 読み取り用（前方互換・寛容）JSON Schema から、書き込み側検証用の厳格版（既知の列挙値・タグのみ許可）を導出する。
 */
const stripOpenFallbacksForStrict = (node: unknown): unknown => {
  if (Array.isArray(node)) {
    return node.map(stripOpenFallbacksForStrict);
  }
  if (!isObj(node)) return node;

  // openEnum / fallbackEnum: anyOf: [{ type: "string", enum: [...] }, { type: "string", ... }]
  if (
    Array.isArray(node.anyOf) &&
    node.anyOf.length === 2 &&
    isObj(node.anyOf[0]) &&
    node.anyOf[0].type === 'string' &&
    Array.isArray(node.anyOf[0].enum) &&
    isObj(node.anyOf[1]) &&
    node.anyOf[1].type === 'string' &&
    node.anyOf[1].enum === undefined &&
    node.anyOf[1].const === undefined
  ) {
    const rest: JsonObj = { ...node };
    delete rest.anyOf;
    return { ...rest, ...node.anyOf[0] };
  }

  const out: JsonObj = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'anyOf' && Array.isArray(v)) {
      const filtered = v.filter((branch) => !isUnknownTagFallbackBranch(branch));
      if (filtered.length === 1) {
        Object.assign(out, stripOpenFallbacksForStrict(filtered[0]) as JsonObj);
        continue;
      }
      out[k] = filtered.map(stripOpenFallbacksForStrict);
      continue;
    }
    out[k] = stripOpenFallbacksForStrict(v);
  }
  return out;
};

/**
 * 正本 Zod スキーマから公開用 JSON Schema（Draft 2020-12 互換、読み取り・前方互換仕様）を生成する。
 */
export const getArchiveJsonSchemas = (): ArchiveJsonSchemas => ({
  manifest: z.toJSONSchema(ArchiveManifestSchema, JSON_SCHEMA_OPTIONS) as JsonObj,
  relations: normalizeRelationsSchema(
    z.toJSONSchema(ArchiveRelationsFileSchema, JSON_SCHEMA_OPTIONS) as JsonObj
  ),
  schema: z.toJSONSchema(NormalizedCollectionSchemaFileSchema, JSON_SCHEMA_OPTIONS) as JsonObj,
  layout: normalizeLayoutSchema(
    z.toJSONSchema(NormalizedLayoutFileSchema, JSON_SCHEMA_OPTIONS) as JsonObj
  ),
  views: normalizeViewsSchema(
    z.toJSONSchema(NormalizedViewsFileSchema, JSON_SCHEMA_OPTIONS) as JsonObj
  ),
  checksums: z.toJSONSchema(ArchiveChecksumsFileSchema, JSON_SCHEMA_OPTIONS) as JsonObj,
});

const SUBTABLE_DISALLOWED_SET = new Set<string>(SUBTABLE_DISALLOWED_FIELD_TYPES);

/**
 * 厳格版 schema.schema.json に、仕様 §4 の 1 階層明細制約（サブテーブル内の禁止型除外）を反映する。
 */
const applyStrictSchemaConstraints = (strictSchema: JsonObj): JsonObj => {
  const props = isObj(strictSchema.properties) ? strictSchema.properties : null;
  const fields = props && isObj(props.fields) ? props.fields : null;
  const fieldItems = fields && isObj(fields.items) ? fields.items : null;
  const fieldProps = fieldItems && isObj(fieldItems.properties) ? fieldItems.properties : null;
  const subFields =
    fieldProps && isObj(fieldProps.subtableFields) ? fieldProps.subtableFields : null;
  const subItems = subFields && isObj(subFields.items) ? subFields.items : null;
  const subProps = subItems && isObj(subItems.properties) ? subItems.properties : null;
  const subType = subProps && isObj(subProps.type) ? subProps.type : null;
  if (subType && Array.isArray(subType.enum)) {
    subType.enum = subType.enum.filter(
      (value) => typeof value !== 'string' || !SUBTABLE_DISALLOWED_SET.has(value)
    );
  }
  return strictSchema;
};

const makeConditionalSchema = (
  condition: JsonObj,
  consequent: JsonObj,
  alternate?: JsonObj
): JsonObj => {
  const entries: Array<[string, JsonObj]> = [
    ['if', condition],
    ['then', consequent],
  ];
  if (alternate !== undefined) {
    entries.push(['else', alternate]);
  }
  return Object.fromEntries(entries);
};

/**
 * 厳格版 relations.schema.json に、仕様 §2「書き込み側の義務」（`findRelationWriteIssues` と同等）を
 * JSON Schema Draft 2020-12 の `if`/`then`/`else` および `dependentRequired` で付与する。
 */
const applyStrictRelationConstraints = (strictRelations: JsonObj): JsonObj => {
  const props = isObj(strictRelations.properties) ? strictRelations.properties : null;
  const relations = props && isObj(props.relations) ? props.relations : null;
  const relItems = relations && isObj(relations.items) ? relations.items : null;
  const relProps = relItems && isObj(relItems.properties) ? relItems.properties : null;
  if (!relItems || !relProps) return strictRelations;

  const sourceObj = isObj(relProps.source) ? relProps.source : null;
  if (sourceObj) {
    sourceObj.dependentRequired = { subtableCode: ['fieldCode'] };
  }

  const targets = isObj(relProps.targets) ? relProps.targets : null;
  const targetItems = targets && isObj(targets.items) ? targets.items : null;
  if (targetItems) {
    targetItems.allOf = [
      makeConditionalSchema(
        {
          properties: { status: { const: 'included' } },
          required: ['status'],
        },
        {
          properties: { archiveCollectionId: { type: 'string', minLength: 1 } },
        },
        {
          properties: { archiveCollectionId: { type: 'null' } },
        }
      ),
    ];
  }

  relItems.allOf = [
    makeConditionalSchema(
      {
        properties: { type: { enum: ['reference', 'lookup'] } },
        required: ['type'],
      },
      {
        properties: {
          source: { required: ['fieldCode'] },
          targets: { items: { required: ['key'] } },
        },
      }
    ),
    makeConditionalSchema(
      {
        properties: { type: { enum: ['lookup', 'relatedRecords', 'action'] } },
        required: ['type'],
      },
      {
        properties: {
          targets: { maxItems: 1 },
        },
      }
    ),
    makeConditionalSchema(
      {
        properties: { type: { const: 'relatedRecords' } },
        required: ['type'],
      },
      {
        required: ['join'],
        properties: {
          join: { minItems: 1 },
        },
      }
    ),
  ];

  return strictRelations;
};

/**
 * 書き込み側（エクスポーター）検証用の厳格版 JSON Schema（現行バージョンで定義済みの列挙値・タグ・書き込み規則のみ受理）を生成する。
 */
export const getStrictArchiveJsonSchemas = (): ArchiveJsonSchemas => {
  const base = getArchiveJsonSchemas();
  return {
    manifest: stripOpenFallbacksForStrict(structuredClone(base.manifest)) as JsonObj,
    relations: applyStrictRelationConstraints(
      stripOpenFallbacksForStrict(structuredClone(base.relations)) as JsonObj
    ),
    schema: applyStrictSchemaConstraints(
      stripOpenFallbacksForStrict(structuredClone(base.schema)) as JsonObj
    ),
    layout: stripOpenFallbacksForStrict(structuredClone(base.layout)) as JsonObj,
    views: stripOpenFallbacksForStrict(structuredClone(base.views)) as JsonObj,
    checksums: stripOpenFallbacksForStrict(structuredClone(base.checksums)) as JsonObj,
  };
};
