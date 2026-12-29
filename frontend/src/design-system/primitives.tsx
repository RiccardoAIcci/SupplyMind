import { forwardRef, useRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type PropsWithChildren, type ReactNode, type RefObject, type SelectHTMLAttributes } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { ChevronDown, X } from "lucide-react";
import styles from "./primitives.module.css";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "primary" | "secondary" | "danger"; loading?: boolean };
export function Button({ tone = "primary", loading, children, className = "", disabled, ...props }: ButtonProps) {
  return <button {...props} disabled={disabled || loading} className={`${styles.button} ${styles[tone]} ${className}`}>{loading ? "处理中..." : children}</button>;
}

export function IconButton({ label, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; children: ReactNode }) {
  return <button {...props} aria-label={label} title={label} className={styles.iconButton}>{children}</button>;
}

const PICKER_INPUT_TYPES = new Set(["date", "datetime-local", "month", "week", "time"]);

export function Input({ onClick, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  const isPicker = Boolean(props.type && PICKER_INPUT_TYPES.has(props.type));
  return <input {...props}
    onClick={(event) => {
      onClick?.(event);
      if (isPicker && !props.disabled && !props.readOnly) {
        const pickerInput = event.currentTarget as HTMLInputElement & { showPicker?: () => void };
        try { pickerInput.showPicker?.(); } catch { /* Browsers without showPicker fall back to the native icon. */ }
      }
    }}
    className={`${styles.input} ${isPicker ? styles.pickerInput : ""} ${props.className || ""}`} />;
}
export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) { return <textarea {...props} className={`${styles.input} ${styles.textarea} ${props.className || ""}`} />; }
export function Badge({ tone = "neutral", children }: PropsWithChildren<{ tone?: "neutral" | "success" | "warning" | "danger" }>) { return <span className={`${styles.badge} ${styles[tone]}`}>{children}</span>; }
export function Card({ children, className = "" }: PropsWithChildren<{ className?: string }>) { return <section className={`${styles.card} ${className}`}>{children}</section>; }
export function Skeleton({ lines = 3 }: { lines?: number }) { return <div className={styles.skeleton} aria-label="内容加载中" role="status">{Array.from({ length: lines }, (_, index) => <span key={index} />)}</div>; }
export function EmptyState({ title, description, action }: { title: string; description: string; action?: ReactNode }) { return <section className={styles.state}><strong>{title}</strong><p>{description}</p>{action}</section>; }
export function ErrorState({ title = "无法加载内容", description, retry }: { title?: string; description: string; retry?: () => void }) { return <section className={styles.state} role="alert"><strong>{title}</strong><p>{description}</p>{retry && <Button tone="secondary" onClick={retry}>重试</Button>}</section>; }
export function PermissionState() { return <EmptyState title="无访问权限" description="当前角色没有执行此操作的权限，请联系组织管理员。" />; }

type ConfirmDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel?: string;
  onConfirm: () => void;
  fallbackFocusRef?: RefObject<HTMLElement>;
};

export function ConfirmDialog({ open, onOpenChange, title, description, confirmLabel = "确认", onConfirm, fallbackFocusRef }: ConfirmDialogProps) {
  const opener = useRef<HTMLElement | null>(null);
  return <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className={styles.overlay} />
      <DialogPrimitive.Content className={styles.dialog}
        onOpenAutoFocus={() => {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (document.activeElement && document.activeElement !== document.body) return;
          const previous = opener.current;
          if (previous?.isConnected && !previous.matches(":disabled, [aria-disabled=true]")) {
            previous.focus({ preventScroll: true });
            if (document.activeElement === previous && previous !== document.body) return;
          }
          const fallback = fallbackFocusRef?.current;
          if (fallback?.isConnected) fallback.focus({ preventScroll: true });
        }}>
        <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
        <DialogPrimitive.Description>{description}</DialogPrimitive.Description>
        <div className={styles.actions}>
          <Button tone="secondary" onClick={() => onOpenChange(false)}>取消</Button>
          <Button tone="danger" onClick={onConfirm}>{confirmLabel}</Button>
        </div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}

export function Tooltip({ label, children }: PropsWithChildren<{ label: string }>) { return <TooltipPrimitive.Provider><TooltipPrimitive.Root><TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger><TooltipPrimitive.Portal><TooltipPrimitive.Content className={styles.tooltip} sideOffset={6}>{label}</TooltipPrimitive.Content></TooltipPrimitive.Portal></TooltipPrimitive.Root></TooltipPrimitive.Provider>; }

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(
  function Select({ className = "", multiple, size, ...props }, ref) {
    const dropdown = !multiple && (!size || size === 1);
    return (
      <span className={styles.selectWrap}>
        <select {...props} ref={ref} multiple={multiple} size={size}
          className={`${styles.input} ${styles.select} ${dropdown ? styles.dropdown : ""} ${className}`} />
        {dropdown && <ChevronDown aria-hidden="true" className={styles.chevron} size={16} />}
      </span>
    );
  },
);

type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  size?: "md" | "lg" | "xl";
  children: ReactNode;
  footer?: ReactNode;
};

export function Dialog({ open, onOpenChange, title, description, size = "md", children, footer }: DialogProps) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={styles.overlay} />
        <DialogPrimitive.Content className={styles.modal} data-size={size}
          {...(description ? {} : { "aria-describedby": undefined })}
          onOpenAutoFocus={() => {
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            if (opener.current?.isConnected) {
              event.preventDefault();
              opener.current.focus();
            }
          }}>
          <header className={styles.modalHeader}>
            <div>
              <DialogPrimitive.Title className={styles.modalTitle}>{title}</DialogPrimitive.Title>
              {description && <DialogPrimitive.Description className={styles.modalDescription}>{description}</DialogPrimitive.Description>}
            </div>
            <DialogPrimitive.Close type="button" aria-label="关闭" className={styles.iconButton}>
              <X aria-hidden="true" size={18} />
            </DialogPrimitive.Close>
          </header>
          <div className={styles.modalBody}>{children}</div>
          {footer != null && <footer className={styles.modalFooter}>{footer}</footer>}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

type TabsProps = {
  label: string;
  items: readonly { value: string; label: ReactNode; content: ReactNode; disabled?: boolean }[];
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
};

export function Tabs({ label, items, value, defaultValue, onValueChange }: TabsProps) {
  return (
    <TabsPrimitive.Root value={value} defaultValue={defaultValue ?? items.find(item => !item.disabled)?.value} onValueChange={onValueChange}>
      <TabsPrimitive.List aria-label={label} className={styles.tabList}>
        {items.map(item => (
          <TabsPrimitive.Trigger key={item.value} value={item.value} disabled={item.disabled} className={styles.tab}>
            {item.label}
          </TabsPrimitive.Trigger>
        ))}
      </TabsPrimitive.List>
      {items.map(item => <TabsPrimitive.Content key={item.value} value={item.value} className={styles.tabPanel}>{item.content}</TabsPrimitive.Content>)}
    </TabsPrimitive.Root>
  );
}
