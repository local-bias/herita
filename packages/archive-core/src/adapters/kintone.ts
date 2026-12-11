import {
  ARCHIVE_FORMAT_VERSION,
  type CanonicalComment,
  type CanonicalEntity,
  type CanonicalFieldValue,
  type CanonicalFileRef,
  type CanonicalRecordInput,
  type CanonicalSubtableRow,
  type NormalizedField,
  type NormalizedLayoutFile,
  type NormalizedLayoutSection,
  type NormalizedView,
  type NormalizedViewsFile,
  resolveFieldType,
} from '@herita/archive-format';
import {
  parseKintoneFilterToRelationFilter,
  parseKintoneSortToRelationSort,
} from './kintone-query.ts';

export {
  parseKintoneFilterToRelationFilter,
  parseKintoneSortToRelationSort,
} from './kintone-query.ts';
export {
  convertKintoneFormFieldsToNormalized,
  KINTONE_RECORD_ID_FIELD,
  type KintoneFieldTypeOptions,
  type KintoneNormalizedSchemaFields,
  mapKintoneFieldType,
} from './kintone-schema.ts';

export type KintoneRawFieldValue = {
  type: string;
  value: unknown;
};

export type KintoneRawRecord = Record<string, KintoneRawFieldValue>;

const isRecordObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const toEntity = (raw: unknown): CanonicalEntity | null => {
  if (!isRecordObject(raw)) return null;
  const code = typeof raw.code === 'string' && raw.code.length > 0 ? raw.code : undefined;
  const name = typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : undefined;
  const id = code ?? name;
  if (!id) return null;
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(code !== undefined ? { code } : {}),
  };
};

const convertKintoneFieldValue = (field: KintoneRawFieldValue): CanonicalFieldValue => {
  const { type, value } = field;
  if (value === null || value === undefined) return null;

  if (type === 'CREATOR' || type === 'MODIFIER') {
    return toEntity(value);
  }

  if (
    type === 'USER_SELECT' ||
    type === 'ORGANIZATION_SELECT' ||
    type === 'GROUP_SELECT' ||
    type === 'STATUS_ASSIGNEE'
  ) {
    if (!Array.isArray(value)) return [];
    const entities: CanonicalEntity[] = [];
    for (const item of value) {
      const entity = toEntity(item);
      if (entity) entities.push(entity);
    }
    return entities;
  }

  if (type === 'FILE') {
    if (!Array.isArray(value)) return [];
    const files: CanonicalFileRef[] = [];
    for (const item of value) {
      if (!isRecordObject(item)) continue;
      const sizeNum =
        typeof item.size === 'number'
          ? item.size
          : typeof item.size === 'string' &&
              item.size.trim() !== '' &&
              Number.isFinite(Number(item.size))
            ? Number(item.size)
            : null;
      files.push({
        sourceFileId: typeof item.fileKey === 'string' ? item.fileKey : null,
        name: typeof item.name === 'string' && item.name.length > 0 ? item.name : 'file',
        mimeType: typeof item.contentType === 'string' ? item.contentType : null,
        sizeBytes: sizeNum,
      });
    }
    return files;
  }

  if (type === 'SUBTABLE') {
    if (!Array.isArray(value)) return [];
    const rows: CanonicalSubtableRow[] = [];
    for (let i = 0; i < value.length; i++) {
      const row = value[i];
      if (!isRecordObject(row) || !isRecordObject(row.value)) continue;
      const rowId =
        typeof row.id === 'string' && row.id.length > 0
          ? row.id
          : typeof row.id === 'number' && Number.isFinite(row.id)
            ? String(row.id)
            : String(i + 1);
      const subFields: Record<string, CanonicalFieldValue> = {};
      for (const [subCode, subField] of Object.entries(row.value)) {
        if (isRecordObject(subField) && typeof subField.type === 'string') {
          subFields[subCode] = convertKintoneFieldValue(subField as KintoneRawFieldValue);
        }
      }
      rows.push({ rowId, fields: subFields });
    }
    return rows;
  }

  if (type === 'CHECK_BOX' || type === 'MULTI_SELECT' || type === 'CATEGORY') {
    if (!Array.isArray(value)) return [];
    return value.filter((v): v is string => typeof v === 'string');
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  return value as CanonicalFieldValue;
};

const findKintoneSystemField = (
  record: KintoneRawRecord,
  type: string
): KintoneRawFieldValue | undefined => {
  for (const field of Object.values(record)) {
    if (field && field.type === type) return field;
  }
  return undefined;
};

/**
 * kintone REST API のレコードオブジェクトを herita 正規化レコード（`CanonicalRecordInput`）へ変換する。
 * 元レコードは無加工のまま `sourceRaw` に可逆保持される。
 */
export const convertKintoneRecordToCanonical = (
  rawRecord: KintoneRawRecord,
  fallbackIndex = 0
): CanonicalRecordInput => {
  const idField = rawRecord.$id ?? findKintoneSystemField(rawRecord, '__ID__');
  const recordId =
    typeof idField?.value === 'string' && idField.value.length > 0
      ? idField.value
      : typeof idField?.value === 'number' && Number.isFinite(idField.value)
        ? String(idField.value)
        : `unknown-${fallbackIndex + 1}`;

  const revField = rawRecord.$revision ?? findKintoneSystemField(rawRecord, '__REVISION__');
  const revision =
    typeof revField?.value === 'string' && revField.value.length > 0
      ? revField.value
      : typeof revField?.value === 'number' && Number.isFinite(revField.value)
        ? String(revField.value)
        : null;

  const createdField = findKintoneSystemField(rawRecord, 'CREATED_TIME');
  const updatedField = findKintoneSystemField(rawRecord, 'UPDATED_TIME');
  const creatorField = findKintoneSystemField(rawRecord, 'CREATOR');
  const modifierField = findKintoneSystemField(rawRecord, 'MODIFIER');

  // 主キー `$id` は `record_id` 型フィールドとしても保持し、ソート・フィルター・照合で参照できるようにする
  const fields: Record<string, CanonicalFieldValue> = { $id: recordId };
  for (const [code, field] of Object.entries(rawRecord)) {
    if (!field || code === '$id' || code === '$revision') continue;
    fields[code] = convertKintoneFieldValue(field);
  }

  return {
    recordId,
    revision,
    createdAt: typeof createdField?.value === 'string' ? createdField.value : null,
    updatedAt: typeof updatedField?.value === 'string' ? updatedField.value : null,
    creator: creatorField ? toEntity(creatorField.value) : null,
    modifier: modifierField ? toEntity(modifierField.value) : null,
    fields,
    sourceRaw: rawRecord,
  };
};

const KINTONE_MENTION_KIND_MAP: Record<string, 'user' | 'group' | 'organization'> = {
  USER: 'user',
  GROUP: 'group',
  ORGANIZATION: 'organization',
};

const toMentionEntity = (raw: unknown): CanonicalEntity | null => {
  if (!isRecordObject(raw) || typeof raw.code !== 'string' || raw.code.length === 0) return null;
  const kind = typeof raw.type === 'string' ? KINTONE_MENTION_KIND_MAP[raw.type] : undefined;
  return { id: raw.code, code: raw.code, ...(kind ? { kind } : {}) };
};

/**
 * kintone の `GET record/comments` レスポンス（またはその `comments` 配列）を正規化コメントへ変換する。
 * kintone のコメント本文はプレーンテキストで、元データは `sourceRaw` へ無加工保持する。
 */
export const convertKintoneCommentsToCanonical = (commentsRaw: unknown): CanonicalComment[] => {
  const list = Array.isArray(commentsRaw)
    ? commentsRaw
    : isRecordObject(commentsRaw) && Array.isArray(commentsRaw.comments)
      ? commentsRaw.comments
      : [];
  const comments: CanonicalComment[] = [];
  for (const item of list) {
    if (!isRecordObject(item)) continue;
    const commentId =
      typeof item.id === 'string' || typeof item.id === 'number' ? String(item.id) : '';
    if (commentId.length === 0) continue;
    const mentions = Array.isArray(item.mentions)
      ? item.mentions.map(toMentionEntity).filter((m): m is CanonicalEntity => m !== null)
      : [];
    comments.push({
      commentId,
      author: toEntity(item.creator),
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : null,
      body: { format: 'text', content: typeof item.text === 'string' ? item.text : '' },
      ...(mentions.length > 0 ? { mentions } : {}),
      sourceRaw: item,
    });
  }
  return comments;
};

/**
 * kintone の `GET app/form/fields` レスポンス（`sourceSchema`）から
 * `GROUP` フィールドの `code -> label` マップを抽出する。
 */
export const extractKintoneGroupLabels = (sourceSchema: unknown): Record<string, string> => {
  const labels: Record<string, string> = {};
  if (!isRecordObject(sourceSchema)) return labels;
  const props = isRecordObject(sourceSchema.properties) ? sourceSchema.properties : sourceSchema;
  for (const [key, value] of Object.entries(props)) {
    if (!isRecordObject(value) || value.type !== 'GROUP') continue;
    const code = typeof value.code === 'string' && value.code.length > 0 ? value.code : key;
    if (typeof value.label === 'string' && value.label.length > 0) {
      labels[code] = value.label;
    }
  }
  return labels;
};

/**
 * kintone の `GET app/form/layout` レスポンスを herita 正規化 `layout.json` へ変換する。
 */
export const convertKintoneLayoutToNormalized = (
  archiveCollectionId: string,
  layoutRaw: unknown,
  schemaFields: readonly NormalizedField[],
  options?: {
    groupLabels?: Readonly<Record<string, string>>;
    sourceSchema?: unknown;
  }
): NormalizedLayoutFile => {
  const fieldByCode = new Map(schemaFields.map((f) => [f.code, f]));
  const groupLabels: Record<string, string> = {
    ...(options?.sourceSchema ? extractKintoneGroupLabels(options.sourceSchema) : {}),
    ...(options?.groupLabels ?? {}),
  };
  const sections: NormalizedLayoutSection[] = [];
  const placed = new Set<string>();

  const extractRowCodes = (rawFields: unknown): string[] => {
    if (!Array.isArray(rawFields)) return [];
    const codes: string[] = [];
    for (const item of rawFields) {
      if (!isRecordObject(item)) continue;
      const code = item.code;
      if (typeof code === 'string' && fieldByCode.has(code) && !placed.has(code)) {
        const field = fieldByCode.get(code)!;
        if (resolveFieldType(field.type) === 'related_list') continue;
        placed.add(code);
        codes.push(code);
      }
    }
    return codes;
  };

  if (isRecordObject(layoutRaw) || Array.isArray(layoutRaw)) {
    const rawList =
      !Array.isArray(layoutRaw) && Array.isArray(layoutRaw.layout)
        ? layoutRaw.layout
        : Array.isArray(layoutRaw)
          ? layoutRaw
          : [];

    for (const block of rawList) {
      if (!isRecordObject(block)) continue;
      if (block.type === 'ROW') {
        const fieldCodes = extractRowCodes(block.fields);
        if (fieldCodes.length > 0) {
          sections.push({ kind: 'row', fieldCodes });
        }
      } else if (block.type === 'GROUP' && Array.isArray(block.layout)) {
        const rows: Array<{ fieldCodes: string[] }> = [];
        for (const inner of block.layout) {
          if (isRecordObject(inner) && inner.type === 'ROW') {
            const fieldCodes = extractRowCodes(inner.fields);
            if (fieldCodes.length > 0) rows.push({ fieldCodes });
          }
        }
        if (rows.length > 0) {
          const code =
            typeof block.code === 'string' && block.code.length > 0
              ? block.code
              : `group-${sections.length}`;
          const label =
            typeof block.label === 'string' && block.label.length > 0
              ? block.label
              : (groupLabels[code] ?? fieldByCode.get(code)?.label ?? code);
          sections.push({ kind: 'group', code, label, rows });
        }
      } else if (block.type === 'SUBTABLE' && typeof block.code === 'string') {
        const field = fieldByCode.get(block.code);
        if (field && !placed.has(block.code)) {
          placed.add(block.code);
          let displayFields: string[] | undefined;
          if (
            Array.isArray(block.fields) &&
            field.subtableFields &&
            field.subtableFields.length > 0
          ) {
            const validSubCodes = new Set(field.subtableFields.map((sf) => sf.code));
            const seenSubCodes = new Set<string>();
            const ordered: string[] = [];
            for (const item of block.fields) {
              if (!isRecordObject(item) || typeof item.code !== 'string') continue;
              if (validSubCodes.has(item.code) && !seenSubCodes.has(item.code)) {
                seenSubCodes.add(item.code);
                ordered.push(item.code);
              }
            }
            if (ordered.length > 0) {
              displayFields = ordered;
            }
          }
          sections.push({
            kind: 'subtable',
            fieldCode: block.code,
            ...(displayFields ? { displayFields } : {}),
          });
        }
      }
    }
  }

  return {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    archiveCollectionId,
    sections,
  };
};

/**
 * kintone の `GET app/views` レスポンスを herita 正規化 `views.json` へ変換する。
 */
export const convertKintoneViewsToNormalized = (
  archiveCollectionId: string,
  viewsRaw: unknown,
  schemaFields: readonly NormalizedField[]
): NormalizedViewsFile => {
  const validCodes = new Set(
    schemaFields.filter((f) => resolveFieldType(f.type) !== 'related_list').map((f) => f.code)
  );
  const collected: Array<{ index: number; view: NormalizedView }> = [];

  if (isRecordObject(viewsRaw)) {
    const viewsObj = isRecordObject(viewsRaw.views) ? viewsRaw.views : viewsRaw;
    for (const [key, rawView] of Object.entries(viewsObj)) {
      if (!isRecordObject(rawView)) continue;
      if (rawView.type !== 'LIST' && rawView.type !== 'CALENDAR') continue;

      const index = Number.isFinite(Number(rawView.index)) ? Number(rawView.index) : 999;
      const id =
        typeof rawView.id === 'string' && rawView.id.length > 0
          ? rawView.id
          : key || `view-${collected.length}`;
      const name = typeof rawView.name === 'string' && rawView.name.length > 0 ? rawView.name : key;
      const sort =
        typeof rawView.sort === 'string' ? parseKintoneSortToRelationSort(rawView.sort) : undefined;
      const parsedFilter =
        typeof rawView.filterCond === 'string'
          ? parseKintoneFilterToRelationFilter(rawView.filterCond)
          : undefined;
      const common = {
        id,
        name,
        ...(parsedFilter?.filter ? { filter: parsedFilter.filter } : {}),
        ...(parsedFilter?.sourceFilter ? { sourceFilter: parsedFilter.sourceFilter } : {}),
        ...(sort && sort.length > 0 ? { sort } : {}),
      };

      if (rawView.type === 'LIST') {
        if (!Array.isArray(rawView.fields)) continue;
        const fields = rawView.fields.filter(
          (code): code is string => typeof code === 'string' && validCodes.has(code)
        );
        if (fields.length === 0) continue;
        collected.push({
          index,
          view: {
            ...common,
            kind: 'list',
            fields,
          },
        });
        continue;
      }

      // CALENDAR ビュー: 日付軸フィールド（date）が有効なスキーマフィールドである場合のみ変換する
      const dateFieldCode =
        typeof rawView.date === 'string' && validCodes.has(rawView.date) ? rawView.date : null;
      if (!dateFieldCode) continue;
      const titleFieldCode =
        typeof rawView.title === 'string' && validCodes.has(rawView.title) ? rawView.title : null;
      const fields =
        titleFieldCode && titleFieldCode !== dateFieldCode
          ? [titleFieldCode, dateFieldCode]
          : [dateFieldCode];
      collected.push({
        index,
        view: {
          ...common,
          kind: 'calendar',
          dateFieldCode,
          fields,
        },
      });
    }
  }

  collected.sort((a, b) => a.index - b.index);
  const views = collected.map((item, idx) => ({
    ...item.view,
    ...(idx === 0 ? { isDefault: true } : {}),
  }));

  return {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    archiveCollectionId,
    views,
  };
};
