import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import type * as React from 'react';
import { cn } from '@/lib/utils.ts';

/**
 * herita ビューアーの Button（hr-btn）。
 * - default = primary：その画面で一番大事な操作にだけ使う
 * - outline = セカンダリ操作（surface の地＋line-strong の枠）
 * - secondary = 押下中・選択中の状態を示すトグル用（accent-tint の地）
 * - ghost = キャンセル・補助操作（link 色の文字）
 * - destructive = 取り消せない操作（danger の地）
 * ホバーは色を一段変えるだけで、動き・影・グラデーションは付けない。
 */
const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-sm border border-transparent font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 cursor-pointer',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary-hover',
        outline: 'border-border-strong bg-card text-foreground hover:bg-muted',
        secondary: 'border-border-strong bg-info-surface text-info hover:bg-muted',
        ghost: 'bg-transparent text-link hover:bg-muted',
        destructive: 'bg-destructive text-on-danger hover:opacity-90',
      },
      size: {
        default: 'h-10 px-5 text-[14px] leading-5 tracking-[0.04em]',
        sm: 'h-8 px-3 text-[13px] leading-5 tracking-[0.02em]',
        icon: 'size-10',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
);

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  };

export const Button = ({
  className,
  variant,
  size,
  asChild = false,
  type = 'button',
  ...props
}: ButtonProps) => {
  const Comp = asChild ? Slot.Root : 'button';
  return (
    <Comp
      type={asChild ? undefined : type}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
};
