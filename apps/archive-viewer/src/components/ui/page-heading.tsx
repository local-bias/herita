import type * as React from 'react';
import { cn } from '@/lib/utils.ts';

/**
 * herita ビューアーの Heading（hr-heading）。
 * 分類ラベル（等幅・英数字のみ）の頭に cobalt の短い罫を1本置き、その下に見出しを置く。
 * 短い罫はページ見出しで唯一の飾りなので、1画面でページ見出しの1か所にだけ使う。
 */
export const PageHeading = ({
  eyebrow,
  title,
  lead,
  badges,
  actions,
  className,
}: {
  /** 分類ラベル。日本語は書かない（例: `ARCHIVE · v1.0.0`） */
  eyebrow: string;
  title: React.ReactNode;
  lead?: React.ReactNode;
  /** 見出しの直後に並べる状態バッジ */
  badges?: React.ReactNode;
  /** 見出しの右側に置く操作 */
  actions?: React.ReactNode;
  className?: string;
}) => (
  <header className={cn('flex flex-wrap items-end justify-between gap-x-6 gap-y-3', className)}>
    <div className="flex min-w-0 flex-col">
      <p className="hr-heading__eyebrow">
        <span className="hr-heading__rule" aria-hidden="true" />
        <span className="min-w-0 truncate">{eyebrow}</span>
      </p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h1 className="text-heading-1 break-words text-foreground">{title}</h1>
        {badges ? <div className="flex flex-wrap items-center gap-2">{badges}</div> : null}
      </div>
      {lead ? (
        <div className="mt-2 max-w-[40em] text-body-sm text-muted-foreground">{lead}</div>
      ) : null}
    </div>
    {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
  </header>
);
