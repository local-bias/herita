import type {
  CanonicalFieldType,
  NormalizedField,
  NormalizedFieldOption,
  NormalizedSubtableField,
} from '@herita/archive-format';

const KINTONE_TYPE_MAP: Record<string, CanonicalFieldType> = {
  SINGLE_LINE_TEXT: 'text',
  MULTI_LINE_TEXT: 'multiline_text',
  RICH_TEXT: 'rich_text',
  LINK: 'link',
  NUMBER: 'number',
  CALC: 'number',
  DATE: 'date',
  TIME: 'time',
  DATETIME: 'datetime',
  DROP_DOWN: 'single_select',
  RADIO_BUTTON: 'single_select',
  STATUS: 'single_select',
  CHECK_BOX: 'multi_select',
  MULTI_SELECT: 'multi_select',
  CATEGORY: 'multi_select',
  USER_SELECT: 'user',
  STATUS_ASSIGNEE: 'user',
  ORGANIZATION_SELECT: 'group',
  GROUP_SELECT: 'group',
  FILE: 'file',
  SUBTABLE: 'subtable',
  REFERENCE_TABLE: 'related_list',
  // 主キー（$id）とアプリコード付きの表示用採番値（レコード番号）を区別する
  __ID__: 'record_id',
  RECORD_NUMBER: 'autonumber',
  CREATED_TIME: 'created_at',
  UPDATED_TIME: 'updated_at',
  CREATOR: 'created_by',
  MODIFIER: 'updated_by',
};

/** レイアウト専用でレコード値を持たないフォーム部品 */
const LAYOUT_ONLY_TYPES = new Set(['GROUP', 'LABEL', 'SPACER', 'HR']);

/**
 * kintone レコードの主キー `$id` を表す正規化フィールド定義。
 * kintone のフォーム設定 API は `$id` を返さないため、主キーでのソート・フィルター・照合に使えるよう補う。
 */
export const KINTONE_RECORD_ID_FIELD: NormalizedField = {
  code: '$id',
  label: 'レコードID',
  type: 'record_id',
  sourceType: '__ID__',
};

export type KintoneFieldTypeOptions = {
  /** `CALC` フィールドの表示形式（`DATE` / `DATETIME` / `TIME` 等） */
  format?: string | null;
  /** `LINK` フィールドのプロトコル（`WEB` / `CALL` / `MAIL`） */
  protocol?: string | null;
};

/**
 * kintone のフィールド型名を herita 正規化フィールド型へ変換する。
 * - `CALC` は `format` に応じて日付・日時・時刻・数値へ振り分ける
 * - `LINK` は `protocol` に応じて URL・電話番号・メールアドレスへ振り分ける
 */
export const mapKintoneFieldType = (
  kintoneType: string,
  options: KintoneFieldTypeOptions = {}
): CanonicalFieldType => {
  if (kintoneType === 'CALC') {
    switch (options.format) {
      case 'DATE':
        return 'date';
      case 'DATETIME':
      case 'DATE_TIME':
        return 'datetime';
      case 'TIME':
        return 'time';
      case 'HOUR_MINUTE':
      case 'DAY_HOUR_MINUTE':
        // REST API の値の単位が形式ごとに異なるため、期間型へは変換せず表示文字列として扱う
        return 'text';
      default:
        return 'number';
    }
  }
  if (kintoneType === 'LINK') {
    if (options.protocol === 'CALL') return 'phone';
    if (options.protocol === 'MAIL') return 'email';
    return 'link';
  }
  return KINTONE_TYPE_MAP[kintoneType] ?? 'json';
};

const isRecordObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const optionalString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

const convertOptions = (raw: unknown): NormalizedFieldOption[] | undefined => {
  if (!isRecordObject(raw)) return undefined;
  const options = Object.entries(raw).map(([key, opt]) => {
    const label = isRecordObject(opt) ? (optionalString(opt.label) ?? key) : key;
    const index = isRecordObject(opt) ? Number(opt.index) : Number.NaN;
    // kintone の選択肢は表示名そのものが値として保存される
    return { value: label, label, ...(Number.isFinite(index) ? { index } : {}) };
  });
  return options.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
};

const convertNumericDisplay = (prop: Record<string, unknown>) => {
  const scale = Number(prop.displayScale);
  const unit = optionalString(prop.unit);
  const position = prop.unitPosition === 'BEFORE' ? 'before' : 'after';
  return {
    ...(typeof prop.displayScale === 'string' && prop.displayScale !== '' && Number.isInteger(scale)
      ? { scale }
      : {}),
    ...(unit ? { unit, unitPosition: position as 'before' | 'after' } : {}),
  };
};

const convertProperty = (key: string, prop: Record<string, unknown>): NormalizedSubtableField => {
  const kintoneType = String(prop.type);
  const code = optionalString(prop.code) ?? key;
  const baseType = mapKintoneFieldType(kintoneType, {
    format: optionalString(prop.format),
    protocol: optionalString(prop.protocol),
  });
  // ルックアップのキーフィールドは他コレクションへの参照として扱う
  const type: CanonicalFieldType = isRecordObject(prop.lookup) ? 'reference' : baseType;
  const isComputed = kintoneType === 'CALC' || prop.autoCalc === true;
  const options = convertOptions(prop.options);
  const isNumeric = type === 'number';

  return {
    code,
    label: optionalString(prop.label) ?? code,
    type,
    sourceType: kintoneType,
    ...(prop.required === true ? { required: true } : {}),
    ...(prop.unique === true ? { unique: true } : {}),
    ...(isComputed ? { computed: true } : {}),
    ...(options && options.length > 0 ? { options } : {}),
    ...(isNumeric ? convertNumericDisplay(prop) : {}),
  };
};

export type KintoneNormalizedSchemaFields = {
  fields: NormalizedField[];
  /** レコード番号（表示用採番値）フィールドのコード */
  displayKeyFieldCode: string | null;
};

/**
 * kintone の `GET app/form/fields` レスポンスを herita 正規化フィールド定義へ変換する。
 * - レイアウト専用部品（グループ・ラベル等）は除外する
 * - 主キー `$id`（`record_id` 型）が無ければ先頭に補う
 * - レコード番号を `displayKeyFieldCode` として返す
 */
export const convertKintoneFormFieldsToNormalized = (
  formFieldsRaw: unknown
): KintoneNormalizedSchemaFields => {
  const props =
    isRecordObject(formFieldsRaw) && isRecordObject(formFieldsRaw.properties)
      ? formFieldsRaw.properties
      : isRecordObject(formFieldsRaw)
        ? formFieldsRaw
        : {};

  const fields: NormalizedField[] = [];
  let displayKeyFieldCode: string | null = null;

  for (const [key, rawProp] of Object.entries(props)) {
    if (!isRecordObject(rawProp) || typeof rawProp.type !== 'string') continue;
    if (LAYOUT_ONLY_TYPES.has(rawProp.type)) continue;

    const base = convertProperty(key, rawProp);
    const subFieldsRaw = rawProp.type === 'SUBTABLE' ? rawProp.fields : undefined;
    const field: NormalizedField = isRecordObject(subFieldsRaw)
      ? {
          ...base,
          subtableFields: Object.entries(subFieldsRaw)
            .filter((entry): entry is [string, Record<string, unknown>] => isRecordObject(entry[1]))
            .map(([subKey, subProp]) => convertProperty(subKey, subProp)),
        }
      : base;
    if (rawProp.type === 'RECORD_NUMBER') displayKeyFieldCode = field.code;
    fields.push(field);
  }

  const hasRecordId = fields.some((f) => f.type === 'record_id');
  return {
    fields: hasRecordId ? fields : [KINTONE_RECORD_ID_FIELD, ...fields],
    displayKeyFieldCode,
  };
};
