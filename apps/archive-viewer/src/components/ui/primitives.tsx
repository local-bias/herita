import { X } from 'lucide-react';
import { Dialog as RadixDialog, Separator as RadixSeparator, Tabs as RadixTabs } from 'radix-ui';
import type * as React from 'react';
import { cn } from '@/lib/utils.ts';

export const Separator = ({
  className,
  orientation = 'horizontal',
  decorative = true,
  ...props
}: React.ComponentProps<typeof RadixSeparator.Root>) => (
  <RadixSeparator.Root
    decorative={decorative}
    orientation={orientation}
    className={cn(
      'shrink-0 bg-border',
      orientation === 'horizontal' ? 'h-px w-full' : 'h-full w-px',
      className
    )}
    {...props}
  />
);

export const Tabs = RadixTabs.Root;

export const TabsList = ({ className, ...props }: React.ComponentProps<typeof RadixTabs.List>) => (
  <RadixTabs.List
    className={cn(
      'inline-flex h-10 items-center gap-1 rounded-sm bg-muted p-1 text-muted-foreground',
      className
    )}
    {...props}
  />
);

export const TabsTrigger = ({
  className,
  ...props
}: React.ComponentProps<typeof RadixTabs.Trigger>) => (
  <RadixTabs.Trigger
    className={cn(
      'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-sm px-3 py-1 text-body-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-45 data-[state=active]:bg-card data-[state=active]:text-foreground cursor-pointer',
      className
    )}
    {...props}
  />
);

export const TabsContent = ({
  className,
  ...props
}: React.ComponentProps<typeof RadixTabs.Content>) => (
  <RadixTabs.Content className={cn('mt-4 focus-visible:outline-none', className)} {...props} />
);

export const Dialog = RadixDialog.Root;
export const DialogTrigger = RadixDialog.Trigger;
export const DialogClose = RadixDialog.Close;

export const DialogContent = ({
  className,
  children,
  ...props
}: React.ComponentProps<typeof RadixDialog.Content>) => (
  <RadixDialog.Portal>
    <RadixDialog.Overlay className="fixed inset-0 bg-[#16202b]/45" />
    <RadixDialog.Content
      className={cn(
        'fixed left-1/2 top-1/2 flex max-h-[88vh] w-[min(94vw,56rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-5 overflow-hidden rounded-lg border border-border bg-card p-6 text-card-foreground shadow-[var(--shadow-md)] focus:outline-none',
        className
      )}
      {...props}
    >
      {children}
      <RadixDialog.Close
        className="absolute right-5 top-5 rounded-sm p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring cursor-pointer"
        aria-label="閉じる"
      >
        <X className="size-5" />
      </RadixDialog.Close>
    </RadixDialog.Content>
  </RadixDialog.Portal>
);

export const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn('flex flex-col gap-1 pr-10', className)} {...props} />
);

export const DialogTitle = ({
  className,
  ...props
}: React.ComponentProps<typeof RadixDialog.Title>) => (
  <RadixDialog.Title className={cn('text-heading-3 text-foreground', className)} {...props} />
);

export const DialogDescription = ({
  className,
  ...props
}: React.ComponentProps<typeof RadixDialog.Description>) => (
  <RadixDialog.Description
    className={cn('text-body-sm text-muted-foreground', className)}
    {...props}
  />
);

export const Empty = ({
  title,
  description,
  icon,
  action,
  className,
}: {
  title: string;
  description?: string;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) => (
  <div
    className={cn(
      'flex flex-col items-center justify-center gap-2 rounded-lg border border-border bg-card px-6 py-12 text-center',
      className
    )}
  >
    {icon ? <div className="text-muted-foreground">{icon}</div> : null}
    <p className="text-heading-3 text-foreground">{title}</p>
    {description ? (
      <p className="max-w-md text-body-sm text-muted-foreground">{description}</p>
    ) : null}
    {action ? <div className="mt-2">{action}</div> : null}
  </div>
);
