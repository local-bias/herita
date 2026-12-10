import type * as React from 'react';
import { cn } from '@/lib/utils.ts';

/** herita ビューアーの入力欄（hr-field__input）。枠は意味を持つ境界なので line-strong。 */
export const Input = ({
  className,
  type = 'text',
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) => (
  <input
    type={type}
    className={cn(
      'flex h-10 w-full rounded-sm border border-input bg-card px-3 text-body text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45',
      className
    )}
    {...props}
  />
);
