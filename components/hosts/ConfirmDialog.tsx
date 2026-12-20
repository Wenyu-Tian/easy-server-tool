"use client";

import * as React from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
  loading?: boolean;
  onConfirm: () => void | Promise<void>;
  /** 附加在标题下方的自定义内容 */
  children?: React.ReactNode;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText = "确认",
  cancelText = "取消",
  destructive = true,
  loading = false,
  onConfirm,
  children,
}: ConfirmDialogProps) {
  const [busy, setBusy] = React.useState(false);
  const isBusy = busy || loading;

  const handleConfirm = async () => {
    if (isBusy) return;
    try {
      setBusy(true);
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (!isBusy ? onOpenChange(next) : undefined)}>
      <DialogContent className="max-w-md" data-testid="confirm-dialog">
        <DialogHeader>
          <div className="mb-2 flex items-center gap-3">
            <div
              className={
                destructive
                  ? "flex size-10 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/15 text-rose-300"
                  : "flex size-10 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/15 text-cyan-300"
              }
            >
              <AlertTriangle className="size-5" />
            </div>
            <DialogTitle>{title}</DialogTitle>
          </div>
          {description ? <DialogDescription className="leading-relaxed">{description}</DialogDescription> : null}
        </DialogHeader>
        {children}
        <DialogFooter className="mt-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isBusy} data-testid="btn-confirm-cancel">
            {cancelText}
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            onClick={handleConfirm}
            disabled={isBusy}
            data-testid="btn-confirm"
          >
            {isBusy && <Loader2 className="size-4 animate-spin" />}
            {confirmText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
