import { z } from 'zod';
import { fallbackEnum } from './open-enum.ts';

export const RelationFilterScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
export type RelationFilterScalar = z.infer<typeof RelationFilterScalarSchema>;

const COMPARISON_OPS = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'contains', 'not_contains'] as const;
const LIST_OPS = ['in', 'not_in'] as const;
const EMPTINESS_OPS = ['is_empty', 'is_not_empty'] as const;
const LOGICAL_OPS = ['and', 'or'] as const;
const NEGATION_OPS = ['not'] as const;

/** 本バージョンで定義済みのフィルター演算子。 */
export const RELATION_FILTER_OPS = [
  ...LOGICAL_OPS,
  ...NEGATION_OPS,
  ...COMPARISON_OPS,
  ...LIST_OPS,
  ...EMPTINESS_OPS,
] as const;
const KNOWN_FILTER_OPS = new Set<string>(RELATION_FILTER_OPS);

type RelationFilterLeaf =
  | {
      op: (typeof COMPARISON_OPS)[number];
      fieldCode: string;
      subtableCode?: string;
      value: RelationFilterScalar;
    }
  | {
      op: (typeof LIST_OPS)[number];
      fieldCode: string;
      subtableCode?: string;
      value: RelationFilterScalar[];
    }
  | {
      op: (typeof EMPTINESS_OPS)[number];
      fieldCode: string;
      subtableCode?: string;
    };

/** 書き込み側が出力する構造化フィルター式（既知の演算子のみ）。 */
export type RelationFilterExpr =
  | { op: (typeof LOGICAL_OPS)[number]; conditions: RelationFilterExpr[] }
  | { op: (typeof NEGATION_OPS)[number]; condition: RelationFilterExpr }
  | RelationFilterLeaf;

/**
 * 読み取り時に未知の演算子（将来のマイナーバージョンで追加された演算子等）を表す内部ノード。
 * ファイルには出力されない。これを含む条件式は静的評価できない（`unsupported`）。
 */
export type UnsupportedRelationFilterNode = { op: '$unsupported'; sourceOp: string };

/** 読み取り時に得られる構造化フィルター式（未知演算子ノードを含みうる）。 */
export type ParsedRelationFilterExpr =
  | { op: (typeof LOGICAL_OPS)[number]; conditions: ParsedRelationFilterExpr[] }
  | { op: (typeof NEGATION_OPS)[number]; condition: ParsedRelationFilterExpr }
  | RelationFilterLeaf
  | UnsupportedRelationFilterNode;

export const RelationFilterExprSchema: z.ZodType<ParsedRelationFilterExpr> = z.lazy(() =>
  z.union([
    z.looseObject({
      op: z.enum(LOGICAL_OPS),
      conditions: z.array(RelationFilterExprSchema),
    }),
    z.looseObject({
      op: z.literal('not'),
      condition: RelationFilterExprSchema,
    }),
    z.looseObject({
      op: z.enum(COMPARISON_OPS),
      fieldCode: z.string().min(1),
      subtableCode: z.string().min(1).optional(),
      value: RelationFilterScalarSchema,
    }),
    z.looseObject({
      op: z.enum(LIST_OPS),
      fieldCode: z.string().min(1),
      subtableCode: z.string().min(1).optional(),
      value: z.array(RelationFilterScalarSchema),
    }),
    z.looseObject({
      op: z.enum(EMPTINESS_OPS),
      fieldCode: z.string().min(1),
      subtableCode: z.string().min(1).optional(),
    }),
    z
      .looseObject({
        op: z
          .string()
          .min(1)
          .refine((op) => !KNOWN_FILTER_OPS.has(op), {
            message: 'Known filter operator has an invalid shape.',
          }),
      })
      .transform(
        (node): UnsupportedRelationFilterNode => ({ op: '$unsupported', sourceOp: node.op })
      ),
  ])
);

/**
 * フィルター式に未知の演算子ノードが含まれるかを判定する。含まれる場合、その式は静的評価できない。
 */
export const findUnsupportedFilterOps = (
  expr: ParsedRelationFilterExpr | null | undefined
): string[] => {
  if (!expr) return [];
  if (expr.op === '$unsupported') return [expr.sourceOp];
  if (expr.op === 'and' || expr.op === 'or') {
    return expr.conditions.flatMap((cond) => findUnsupportedFilterOps(cond));
  }
  if (expr.op === 'not') {
    return findUnsupportedFilterOps(expr.condition);
  }
  return [];
};

export const RelationSortClauseSchema = z.looseObject({
  fieldCode: z.string().min(1),
  direction: fallbackEnum(['asc', 'desc'], 'asc'),
});
export type RelationSortClause = z.infer<typeof RelationSortClauseSchema>;

/**
 * 元システムの条件式（方言付き）。取得条件やフィルター条件の原文を記録する。
 */
export const SourceQueryMetaSchema = z.looseObject({
  dialect: z.string().min(1),
  expression: z.string(),
});
export type SourceQueryMeta = z.infer<typeof SourceQueryMetaSchema>;

/**
 * 元システムのフィルター条件式メタデータ。
 * 動的関数（TODAY() 等）や未対応演算子を含み AST へ正規化できなかった場合は `evaluable: false` とする。
 */
export const SourceFilterMetaSchema = SourceQueryMetaSchema.extend({
  evaluable: z.boolean(),
  unsupportedReason: z.string().optional(),
});
export type SourceFilterMeta = z.infer<typeof SourceFilterMetaSchema>;
