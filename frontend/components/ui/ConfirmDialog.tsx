"use client";

import { useState, type ReactNode } from "react";
import { Button } from "./Button";
import { Input } from "./Input";
import { Modal } from "./Modal";

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel = "Confirm",
  destructive = true,
  loading,
  confirmText,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: ReactNode;
  description?: ReactNode;
  confirmLabel?: string;
  destructive?: boolean;
  loading?: boolean;
  /** When set, user must type this exact text to enable confirmation. */
  confirmText?: string;
}) {
  const [typed, setTyped] = useState("");
  const close = () => {
    setTyped("");
    onClose();
  };
  const blocked = confirmText !== undefined && typed !== confirmText;

  return (
    <Modal
      open={open}
      onClose={close}
      size="sm"
      title={title}
      description={description}
      footer={
        <>
          <Button variant="outline" onClick={close} disabled={loading}>
            Cancel
          </Button>
          <Button
            variant={destructive ? "danger" : "primary"}
            loading={loading}
            disabled={blocked}
            onClick={async () => {
              await onConfirm();
              setTyped("");
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {confirmText !== undefined ? (
        <Input
          autoFocus
          label={
            <>
              Type <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">{confirmText}</span> to
              confirm
            </>
          }
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
          mono
        />
      ) : null}
    </Modal>
  );
}
