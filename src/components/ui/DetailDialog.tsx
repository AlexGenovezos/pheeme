import { X } from "lucide-react";
import { type ReactNode, useId } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "./IconButton";
import { Modal } from "./Modal";
import "./DetailDialog.css";
import "./Surface.css";

/** A bounded detail window for contextual files and people, with the app's modal key handling. */
export function DetailDialog({
  title,
  onClose,
  children,
  className,
}: {
  title: string;
  onClose(): void;
  children: ReactNode;
  /** Added to the dialog's own classes, for its size. */
  className?: string;
}) {
  const titleId = useId();
  return createPortal(
    <Modal
      title={title}
      titleId={titleId}
      onClose={onClose}
      className={
        className ? `detail-dialog dialog-surface ${className}` : "detail-dialog dialog-surface"
      }
      scrimClassName="detail-dialog-scrim"
      titleClassName="detail-dialog__title"
      titleActions={<IconButton label="Close" icon={<X />} onClick={onClose} />}
    >
      {children}
    </Modal>,
    document.body,
  );
}
