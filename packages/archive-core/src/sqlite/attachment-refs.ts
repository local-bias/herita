import {
  type AttachmentOwnerKind,
  type CanonicalFileRef,
  type CanonicalRecordInput,
  type CanonicalSubtableRow,
  type NormalizedField,
  resolveFieldType,
} from '@herita/archive-format';

/**
 * ビルダーが取得対象として発見した添付ファイル参照。
 * - `ownerKind === 'field'`: `fieldCode`（サブテーブル内なら `subtableCode` / `rowId` も）を持つ
 * - `ownerKind === 'record'`: レコードに直接紐づく（`fieldCode` は `null`）
 * - `ownerKind === 'body'`: レコード本文（`records.body`）に埋め込まれた添付（`fieldCode` は `null`）
 * - `ownerKind === 'comment'`: `ownerId` にコメントIDを持つ（`fieldCode` は `null`）
 */
export type DiscoveredAttachmentRef = {
  recordId: string;
  ownerKind: AttachmentOwnerKind;
  ownerId: string | null;
  fieldCode: string | null;
  subtableCode: string | null;
  rowId: string | null;
  /** アダプターが事前指定した添付ID（`herita-attachment://` 参照用・任意） */
  preassignedAttachmentId?: string | null;
  sourceFileId: string | null;
  /** 外部リンク添付の URL（`sourceFileId === null` の場合、ダウンロードせず `status: 'external'` で記録） */
  externalUrl: string | null;
  originalName: string;
  mimeType: string | null;
  sizeBytes: number | null;
};

const isRecordObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const toNullableString = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;

const toFiniteNumberOrNull = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

type RefLocation = Omit<
  DiscoveredAttachmentRef,
  | 'preassignedAttachmentId'
  | 'sourceFileId'
  | 'externalUrl'
  | 'originalName'
  | 'mimeType'
  | 'sizeBytes'
>;

const toRefs = (items: unknown, location: RefLocation): DiscoveredAttachmentRef[] => {
  if (!Array.isArray(items)) return [];
  const refs: DiscoveredAttachmentRef[] = [];
  for (const item of items) {
    if (!isRecordObject(item)) continue;
    const file = item as CanonicalFileRef;
    const sourceFileId = toNullableString(file.sourceFileId);
    const externalUrl = toNullableString(file.externalUrl);
    if (!sourceFileId && !externalUrl) continue;
    const preassigned = toNullableString(file.attachmentId);
    refs.push({
      ...location,
      ...(preassigned ? { preassignedAttachmentId: preassigned } : {}),
      sourceFileId,
      externalUrl,
      originalName: toNullableString(file.name) ?? 'file',
      mimeType: toNullableString(file.mimeType),
      sizeBytes: toFiniteNumberOrNull(file.sizeBytes),
    });
  }
  return refs;
};

const resolveSubtableRowId = (row: CanonicalSubtableRow, rowIndex: number): string =>
  typeof row.rowId === 'string' && row.rowId.length > 0 ? row.rowId : String(rowIndex + 1);

const collectFieldRefs = (
  record: CanonicalRecordInput,
  fileFieldCodes: ReadonlySet<string>,
  subtableFileFields: ReadonlyMap<string, ReadonlySet<string>>
): DiscoveredAttachmentRef[] => {
  const refs: DiscoveredAttachmentRef[] = [];
  const base = { recordId: record.recordId, ownerKind: 'field' as const, ownerId: null };
  for (const [fieldCode, value] of Object.entries(record.fields)) {
    if (fileFieldCodes.has(fieldCode)) {
      refs.push(...toRefs(value, { ...base, fieldCode, subtableCode: null, rowId: null }));
      continue;
    }
    const subFiles = subtableFileFields.get(fieldCode);
    if (!subFiles || !Array.isArray(value)) continue;
    for (let rowIndex = 0; rowIndex < value.length; rowIndex++) {
      const subRow = value[rowIndex] as CanonicalSubtableRow | undefined;
      if (!subRow || !isRecordObject(subRow) || !isRecordObject(subRow.fields)) continue;
      const rowId = resolveSubtableRowId(subRow, rowIndex);
      for (const [subFieldCode, subVal] of Object.entries(subRow.fields)) {
        if (!subFiles.has(subFieldCode)) continue;
        refs.push(
          ...toRefs(subVal, { ...base, fieldCode: subFieldCode, subtableCode: fieldCode, rowId })
        );
      }
    }
  }
  return refs;
};

const collectRecordLevelRefs = (record: CanonicalRecordInput): DiscoveredAttachmentRef[] => {
  const location = { recordId: record.recordId, fieldCode: null, subtableCode: null, rowId: null };
  const refs = [
    ...toRefs(record.attachments, { ...location, ownerKind: 'record', ownerId: null }),
    ...toRefs(record.body?.attachments, { ...location, ownerKind: 'body', ownerId: null }),
  ];
  for (const comment of record.comments ?? []) {
    refs.push(
      ...toRefs(comment.attachments, {
        ...location,
        ownerKind: 'comment',
        ownerId: comment.commentId,
      })
    );
  }
  return refs;
};

/**
 * レコード群から取得対象の添付参照を、フィールド・レコード・コメントの順に列挙する。
 */
export const collectAttachmentRefsFromRecords = (
  records: readonly CanonicalRecordInput[],
  schemaFields: readonly NormalizedField[]
): DiscoveredAttachmentRef[] => {
  const fileFieldCodes = new Set<string>();
  const subtableFileFields = new Map<string, Set<string>>();

  for (const field of schemaFields) {
    const type = resolveFieldType(field.type);
    if (type === 'file') {
      fileFieldCodes.add(field.code);
    } else if (type === 'subtable' && field.subtableFields) {
      const subFiles = new Set(
        field.subtableFields
          .filter((sf) => resolveFieldType(sf.type) === 'file')
          .map((sf) => sf.code)
      );
      if (subFiles.size > 0) subtableFileFields.set(field.code, subFiles);
    }
  }

  return records.flatMap((record) => [
    ...collectFieldRefs(record, fileFieldCodes, subtableFileFields),
    ...collectRecordLevelRefs(record),
  ]);
};
