'use client';

import { X } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useEffect, useId, useRef } from 'react';
import { appendSourcePagePathToContactUrl } from '@/lib/docs-locale';

export type CommercialContactDialogProps = {
  url: string;
  label?: string;
  title: string;
  description: string;
  closeLabel: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  showTrigger?: boolean;
};

/**
 * 在商业版文档中居中打开官网咨询页，保持用户当前的阅读位置不变。
 * 使用原生 dialog 以获得 Esc 关闭、焦点回收和移动端适配能力。
 * 默认由组件内部按钮控制，也支持由文档导航等外部触发源控制。
 */
export function CommercialContactDialog({
  url,
  label,
  title,
  description,
  closeLabel,
  open,
  onOpenChange,
  showTrigger = true
}: CommercialContactDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const pathname = usePathname();
  const resolvedUrl = appendSourcePagePathToContactUrl(url, pathname ?? '');
  const isControlled = open !== undefined;

  useEffect(() => {
    if (!isControlled || !dialogRef.current) return;

    if (open && !dialogRef.current.open) {
      dialogRef.current.showModal();
    } else if (!open && dialogRef.current.open) {
      dialogRef.current.close();
    }
  }, [isControlled, open]);

  const openDialog = () => {
    if (isControlled) {
      onOpenChange?.(true);
      return;
    }

    if (!dialogRef.current?.open) {
      dialogRef.current?.showModal();
    }
  };

  const closeDialog = () => {
    if (isControlled) {
      onOpenChange?.(false);
      return;
    }

    dialogRef.current?.close();
  };

  const handleDialogClose = () => {
    if (isControlled) {
      onOpenChange?.(false);
    }
  };

  return (
    <>
      {showTrigger && (
        <button
          type="button"
          onClick={openDialog}
          aria-haspopup="dialog"
          className="cursor-pointer font-medium text-fd-primary underline decoration-fd-primary/40 underline-offset-4 transition-colors hover:decoration-fd-primary focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fd-ring"
        >
          {label}
        </button>
      )}

      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        className="docs-contact-dialog"
        onClose={handleDialogClose}
      >
        <div className="flex size-full min-h-0 flex-col">
          <div
            role="banner"
            className="flex h-14 min-h-0 shrink-0 items-center justify-between gap-3 border-b border-fd-border px-4 py-0 sm:px-5"
          >
            <div className="min-w-0">
              <div
                id={titleId}
                role="heading"
                aria-level={2}
                className="truncate text-lg font-semibold leading-5 text-fd-foreground"
              >
                {title}
              </div>
              <div className="mt-0.5 truncate text-xs leading-4 text-fd-muted-foreground">
                {description}
              </div>
            </div>
            <button
              type="button"
              onClick={closeDialog}
              aria-label={closeLabel}
              className="shrink-0 cursor-pointer rounded-full p-1 text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fd-ring"
            >
              <X aria-hidden="true" className="size-5" />
            </button>
          </div>

          <iframe
            src={resolvedUrl}
            title={title}
            className="block min-h-0 flex-1 border-0 bg-fd-background"
            loading="lazy"
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>
      </dialog>
    </>
  );
}
