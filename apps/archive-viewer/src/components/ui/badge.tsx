import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';
import { cn } from '@/lib/utils.ts';

/**
 * herita ビューアーの Badge（hr-badge）。ピル型ではなく角の小さい四角。
 * 状態は必ず言葉で書き、色だけに頼らない。
 * - outline：補足的な属性（「起点」「n 件」など）を細い枠で示す
 * - meta：バージョン・ID 等の英数字を等幅で示す（日本語には使わない）
 */
const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-sm px-2 py-px text-caption font-semibold whitespace-nowrap [&_svg]:size-3',
  {
    variants: {
      variant: {
        secondary: 'bg-muted text-muted-foreground',
        info: 'bg-info-surface text-info',
        outline: 'bg-transparent text-muted-foreground shadow-[inset_0_0_0_1px_var(--line-strong)]',
        meta: 'bg-transparent font-mono font-medium text-meta text-muted-foreground shadow-[inset_0_0_0_1px_var(--line-strong)]',
        success: 'bg-success-surface text-success',
        warning: 'bg-warning-surface text-warning',
        destructive: 'bg-destructive-surface text-destructive',
      },
    },
    defaultVariants: {
      variant: 'secondary',
    },
  }
);

export type BadgeProps = React.HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>;

export const Badge = ({ className, variant, ...props }: BadgeProps) => (
  <span className={cn(badgeVariants({ variant, className }))} {...props} />
);
