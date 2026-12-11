import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';
import { cn } from '@/lib/utils.ts';

/**
 * herita ビューアーの Notice（hr-notice）。淡い地＋line の1px枠。左端の色帯は使わない。
 * 見出しとアイコンだけを状態色にし、本文は ink で読ませる。
 */
const alertVariants = cva(
  'relative flex w-full gap-3 rounded-md border border-border p-4 text-foreground [&>svg]:mt-[3px] [&>svg]:size-5 [&>svg]:shrink-0 [&>svg]:text-(--notice-ink)',
  {
    variants: {
      variant: {
        default: 'bg-info-surface [--notice-ink:var(--info-ink)]',
        warning: 'bg-warning-surface [--notice-ink:var(--warning-ink)]',
        destructive: 'bg-destructive-surface [--notice-ink:var(--danger)]',
        success: 'bg-success-surface [--notice-ink:var(--success)]',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
);

export type AlertProps = React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof alertVariants>;

export const Alert = ({ className, variant, role, ...props }: AlertProps) => (
  <div
    role={role ?? (variant === 'destructive' ? 'alert' : 'note')}
    className={cn(alertVariants({ variant, className }))}
    {...props}
  />
);

export const AlertTitle = ({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) => (
  <h5
    className={cn('text-[15px] leading-[26px] font-semibold text-(--notice-ink)', className)}
    {...props}
  />
);

export const AlertDescription = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn('text-body-sm text-foreground', className)} {...props} />
);
