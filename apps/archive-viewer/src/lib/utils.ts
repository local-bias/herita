import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/**
 * herita ビューアーの文字スタイル（globals.css の @theme で定義）を font-size として認識させる。
 * 未登録のままだと text-body-sm と text-muted-foreground が同じ「文字色」扱いになり、片方が消える。
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: [
        'display',
        'heading-1',
        'heading-2',
        'heading-3',
        'body',
        'body-sm',
        'caption',
        'code',
        'meta',
      ],
    },
  },
});

export const cn = (...inputs: ClassValue[]): string => twMerge(clsx(inputs));
