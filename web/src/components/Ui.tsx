import {
  Children,
  Fragment,
  cloneElement,
  isValidElement,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import type { ApiError } from '../api.ts';
import type { FlashMessage } from '../hooks.ts';
import type { StatusMeta, Tone } from '../labels.ts';
import { percent } from '../format.ts';
import { Link } from '../router.tsx';
import { Icon, type IconName } from './Icons.tsx';

/* ------------------------------------------------------------------ */
/* buttons                                                            */
/* ------------------------------------------------------------------ */

export type ButtonVariant = 'primary' | 'secondary' | 'plain' | 'destructive' | 'ghost';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: IconName;
  fullWidth?: boolean;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  fullWidth = false,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  const classes = [
    'btn',
    `btn-${variant}`,
    size === 'md' ? '' : `btn-${size}`,
    fullWidth ? 'btn-full' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <button
      {...rest}
      type={type}
      className={classes}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
    >
      {loading ? <Spinner size="sm" /> : icon ? <Icon name={icon} size={size === 'sm' ? 16 : 18} /> : null}
      {children}
    </button>
  );
}

export interface IconButtonProps {
  label: string;
  icon: IconName;
  onClick?: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  className?: string;
}

export function IconButton({ label, icon, onClick, variant = 'ghost', disabled, className }: IconButtonProps) {
  return (
    <button
      type="button"
      className={`btn btn-${variant} btn-icon-only ${className ?? ''}`}
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
    >
      <Icon name={icon} size={18} />
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* surfaces                                                           */
/* ------------------------------------------------------------------ */

export function Card({
  children,
  className,
  padded = true,
}: {
  children: ReactNode;
  className?: string;
  padded?: boolean;
}) {
  return <div className={['card', padded ? '' : 'card-flush', className ?? ''].filter(Boolean).join(' ')}>{children}</div>;
}

export function Group({
  header,
  headerAction,
  footer,
  children,
  className,
}: {
  header?: ReactNode;
  headerAction?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const title = header ? <h2 className="group-header">{header}</h2> : null;
  return (
    <section className={['group', className ?? ''].filter(Boolean).join(' ')}>
      {headerAction ? <div className="group-heading">{title}{headerAction}</div> : title}
      <div className="group-body">{children}</div>
      {footer ? <p className="group-footer">{footer}</p> : null}
    </section>
  );
}

export interface RowProps {
  title: ReactNode;
  subtitle?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
  href?: string;
  chevron?: boolean;
  className?: string;
  disabled?: boolean;
  /** Set on the clickable (button) branch only, e.g. for expandable rows. */
  ariaExpanded?: boolean;
}

export function Row({
  title,
  subtitle,
  leading,
  trailing,
  onClick,
  href,
  chevron = Boolean(onClick || href),
  className,
  disabled,
  ariaExpanded,
}: RowProps) {
  const body = (
    <>
      {leading}
      <span className="row-main">
        <span className="row-title">{title}</span>
        {subtitle ? <span className="row-sub">{subtitle}</span> : null}
      </span>
      {trailing ? <span className="row-trailing">{trailing}</span> : null}
      {chevron ? (
        <span className="row-chevron" aria-hidden="true">
          <Icon name="chevronRight" size={17} />
        </span>
      ) : null}
    </>
  );
  const classes = ['row', onClick || href ? 'row-clickable' : '', className ?? ''].filter(Boolean).join(' ');
  if (href) {
    return (
      <Link to={href} className={classes} aria-disabled={disabled || undefined}>
        {body}
      </Link>
    );
  }
  if (onClick) {
    return (
      <button
        type="button"
        className={classes}
        onClick={onClick}
        disabled={disabled}
        aria-expanded={ariaExpanded}
      >
        {body}
      </button>
    );
  }
  return <div className={classes}>{body}</div>;
}

export function RowIcon({ name, tone = 'blue' }: { name: IconName; tone?: Tone }) {
  return (
    <span className={`row-icon tone-soft-${tone}`} aria-hidden="true">
      <Icon name={name} size={17} />
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* forms                                                             */
/* ------------------------------------------------------------------ */

type IdCarrier = { id?: string };

function isFormControl(element: ReactElement): boolean {
  const type = element.type;
  return (
    type === TextInput ||
    type === TextArea ||
    type === Select ||
    type === 'input' ||
    type === 'select' ||
    type === 'textarea'
  );
}

/**
 * Gives the first form control inside `node` the field id (or keeps the id it
 * already has). Wrapper elements such as `.field-inline` are walked through so
 * the label still points at the control rather than the wrapper.
 */
function assignFieldId(node: ReactNode, id: string): { node: ReactNode; id: string | null } {
  let assigned: string | null = null;

  const visit = (current: ReactNode): ReactNode => {
    if (assigned !== null) return current;
    return Children.map(current, (child) => {
      if (assigned !== null || !isValidElement(child)) return child;
      if (isFormControl(child)) {
        const existing = (child.props as IdCarrier).id;
        if (typeof existing === 'string' && existing.length > 0) {
          assigned = existing;
          return child;
        }
        assigned = id;
        return cloneElement(child as ReactElement<IdCarrier>, { id });
      }
      if (child.type === Fragment || typeof child.type === 'string') {
        const props = child.props as { children?: ReactNode };
        if (props.children === undefined) return child;
        const nextChildren = visit(props.children);
        if (nextChildren === props.children) return child;
        return cloneElement(child as ReactElement<{ children?: ReactNode }>, { children: nextChildren });
      }
      return child;
    });
  };

  return { node: visit(node), id: assigned };
}

export function Field({
  label,
  hint,
  error,
  htmlFor,
  children,
}: {
  label?: string;
  /** Short hint text or an `<InfoTip />`; omit when the label already explains it. */
  hint?: ReactNode;
  error?: string | null;
  htmlFor?: string;
  children: ReactNode;
}) {
  const generatedId = useId();
  const { node, id } = assignFieldId(children, htmlFor ?? generatedId);
  // Prefer the id actually attached to the control: an existing control id is
  // never overwritten, so the label must follow it to keep the association.
  const labelFor = id ?? htmlFor ?? undefined;
  return (
    <div className="field">
      {label ? (
        <label className="field-label" htmlFor={labelFor}>
          {label}
        </label>
      ) : null}
      {node}
      {error ? <p className="field-error">{error}</p> : hint ? <p className="field-hint">{hint}</p> : null}
    </div>
  );
}

/**
 * Accessible "i" affordance for supplemental help. Hover/focus shows the bubble
 * on desktop, tap toggles it on touch devices; the `title` attribute is the
 * fallback and `aria-describedby` keeps the text available to screen readers.
 */
export function InfoTip({
  label,
  tip,
  tone = 'info',
}: {
  label: string;
  tip: string;
  tone?: 'info' | 'warning';
}) {
  const [open, setOpen] = useState(false);
  const tipId = useId();
  return (
    <span className="info-tip">
      <button
        type="button"
        className={['info-tip-trigger', `info-tip-${tone}`].join(' ')}
        aria-label={label}
        aria-describedby={tipId}
        aria-expanded={open}
        title={tip}
        onClick={() => setOpen((value) => !value)}
        onBlur={() => setOpen(false)}
      >
        <Icon name={tone === 'warning' ? 'alert' : 'info'} size={14} />
      </button>
      <span role="tooltip" id={tipId} className="info-tip-bubble" data-open={open || undefined}>
        {tip}
      </span>
    </span>
  );
}

export type TextInputProps = InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean };

export function TextInput({ invalid, className, ...rest }: TextInputProps) {
  return <input className={['input', invalid ? 'invalid' : '', className ?? ''].filter(Boolean).join(' ')} {...rest} />;
}

export type TextAreaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean };

export function TextArea({ invalid, className, ...rest }: TextAreaProps) {
  return <textarea className={['input', 'textarea', invalid ? 'invalid' : '', className ?? ''].filter(Boolean).join(' ')} {...rest} />;
}

export type SelectProps = SelectHTMLAttributes<HTMLSelectElement> & { invalid?: boolean };

export function Select({ invalid, className, children, ...rest }: SelectProps) {
  return (
    <select className={['input', 'select', invalid ? 'invalid' : '', className ?? ''].filter(Boolean).join(' ')} {...rest}>
      {children}
    </select>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="toggle"
      data-on={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  count?: number;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className,
  ariaLabel,
}: {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  className?: string;
  /** Accessible name of the tab list; the visible tabs do not carry one. */
  ariaLabel?: string;
}) {
  return (
    <div
      className={['segmented', className ?? ''].filter(Boolean).join(' ')}
      role="tablist"
      aria-label={ariaLabel}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            data-active={active}
            onClick={() => onChange(option.value)}
          >
            {option.label}
            {option.count !== undefined ? <span className="seg-count">{option.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* status / feedback                                                  */
/* ------------------------------------------------------------------ */

export function Pill({ meta, dot = true, className }: { meta: StatusMeta; dot?: boolean; className?: string }) {
  return (
    <span className={['pill', `pill-${meta.tone}`, className ?? ''].filter(Boolean).join(' ')}>
      {dot ? <span className="pill-dot" aria-hidden="true" /> : null}
      {meta.label}
    </span>
  );
}

export function Badge({ children, tone = 'gray' }: { children: ReactNode; tone?: Tone }) {
  return <span className={`pill pill-${tone}`}>{children}</span>;
}

export function ProgressBar({
  value,
  max,
  tone = 'blue',
  label,
}: {
  value?: number | null;
  max?: number | null;
  tone?: Tone;
  label?: string;
}) {
  const pct = percent(value, max);
  if (pct === null) {
    return (
      <span className="progress progress-indeterminate" role="progressbar" aria-label={label ?? '进行中'}>
        <span className={`progress-fill tone-bg-${tone}`} />
      </span>
    );
  }
  return (
    <span
      className="progress"
      role="progressbar"
      aria-label={label ?? '进度'}
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <span className={`progress-fill tone-bg-${tone}`} style={{ width: `${pct}%` }} />
    </span>
  );
}

export function Spinner({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  return <span className={`spinner spinner-${size}`} role="status" aria-label="加载中" />;
}

export function Notice({
  tone = 'info',
  title,
  children,
  onDismiss,
}: {
  tone?: 'info' | 'success' | 'error' | 'warning';
  title?: string;
  children: ReactNode;
  onDismiss?: () => void;
}) {
  const icon: IconName = tone === 'error' ? 'xCircle' : tone === 'success' ? 'checkCircle' : tone === 'warning' ? 'alert' : 'info';
  return (
    <div className={`notice notice-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <span className="notice-icon" aria-hidden="true">
        <Icon name={icon} size={18} />
      </span>
      <div className="notice-body">
        {title ? <p className="notice-title">{title}</p> : null}
        <div className="notice-text">{children}</div>
      </div>
      {onDismiss ? (
        <button type="button" className="notice-close" aria-label="关闭" onClick={onDismiss}>
          <Icon name="close" size={15} />
        </button>
      ) : null}
    </div>
  );
}

export function FlashBar({ flash, onDismiss }: { flash: FlashMessage | null; onDismiss?: () => void }) {
  if (!flash) return null;
  return (
    <Notice tone={flash.tone} onDismiss={onDismiss}>
      {flash.text}
    </Notice>
  );
}

/* ------------------------------------------------------------------ */
/* states                                                            */
/* ------------------------------------------------------------------ */

export function EmptyState({
  icon = 'info',
  title,
  description,
  action,
  className,
}: {
  icon?: IconName;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={['state', className ?? ''].filter(Boolean).join(' ')}>
      <span className="state-icon" aria-hidden="true">
        <Icon name={icon} size={24} />
      </span>
      <p className="state-title">{title}</p>
      {description ? <p className="state-desc">{description}</p> : null}
      {action ? <div className="state-action">{action}</div> : null}
    </div>
  );
}

export function ErrorState({
  error,
  onRetry,
  retryLabel = '重试',
}: {
  error: ApiError | Error | string | null;
  onRetry?: () => void;
  retryLabel?: string;
}) {
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : '发生了未知错误';
  return (
    <div className="state state-error" role="alert">
      <span className="state-icon state-icon-error" aria-hidden="true">
        <Icon name="alert" size={24} />
      </span>
      <p className="state-title">加载失败</p>
      <p className="state-desc">{message}</p>
      {onRetry ? (
        <div className="state-action">
          <Button variant="secondary" icon="refresh" onClick={onRetry}>
            {retryLabel}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function LoadingState({ label = '加载中…' }: { label?: string }) {
  return (
    <div className="state" role="status">
      <Spinner size="lg" />
      <p className="state-desc">{label}</p>
    </div>
  );
}

export function ListSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="skeleton-list" aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => (
        <div className="skeleton-row" key={index}>
          <span className="skeleton skeleton-avatar" />
          <span className="skeleton skeleton-line" style={{ width: `${52 + ((index * 17) % 38)}%` }} />
        </div>
      ))}
    </div>
  );
}

export function AsyncSection({
  loading,
  error,
  onRetry,
  skeleton,
  children,
}: {
  loading: boolean;
  error: ApiError | null;
  onRetry?: () => void;
  skeleton?: ReactNode;
  children: ReactNode;
}) {
  if (loading) return <>{skeleton ?? <ListSkeleton />}</>;
  if (error) return <ErrorState error={error} onRetry={onRetry} />;
  return <>{children}</>;
}

/* ------------------------------------------------------------------ */
/* layout helpers                                                    */
/* ------------------------------------------------------------------ */

export function PageHeader({
  title,
  subtitle,
  backTo,
  backLabel = '返回',
  eyebrow,
  actions,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  backTo?: string;
  backLabel?: string;
  eyebrow?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={'page-header-block' + (className ? ' ' + className : '')}>
      {backTo ? (
        <Link to={backTo} className="back-link">
          <Icon name="chevronLeft" size={18} />
          {backLabel}
        </Link>
      ) : null}
      <div className="page-header">
        <div className="page-header-text">
          {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
          <h1 className="page-title">{title}</h1>
          {subtitle ? <p className="page-subtitle">{subtitle}</p> : null}
        </div>
        {actions ? <div className="page-actions">{actions}</div> : null}
      </div>
    </header>
  );
}

export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={['toolbar', className ?? ''].filter(Boolean).join(' ')}>{children}</div>;
}

export function StatTile({
  to,
  icon,
  tone = 'blue',
  value,
  label,
  hint,
}: {
  to?: string;
  icon: IconName;
  tone?: Tone;
  value: ReactNode;
  label: string;
  hint?: ReactNode;
}) {
  const content = (
    <>
      <span className={`stat-icon tone-soft-${tone}`} aria-hidden="true">
        <Icon name={icon} size={18} />
      </span>
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
      {hint ? <span className="stat-hint">{hint}</span> : null}
    </>
  );
  if (to) {
    return (
      <Link to={to} className="stat">
        {content}
      </Link>
    );
  }
  return <div className="stat">{content}</div>;
}

export function KeyValue({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="kv">
      <span className="kv-label">{label}</span>
      <span className={['kv-value', mono ? 'mono' : ''].filter(Boolean).join(' ')}>{value}</span>
    </div>
  );
}

export function CopyButton({ text, label = '复制' }: { text: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
    window.setTimeout(() => setState('idle'), 2000);
  };
  return (
    <Button size="sm" variant="plain" icon="copy" onClick={() => void copy()}>
      {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : label}
    </Button>
  );
}

export function CodeBlock({ children }: { children: string }) {
  return (
    <div className="code-block">
      <pre className="code mono">{children}</pre>
      <CopyButton text={children} />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* modal sheet                                                       */
/* ------------------------------------------------------------------ */

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => element.getClientRects().length > 0 && element.getAttribute('aria-hidden') !== 'true',
  );
}

export function Sheet({
  open,
  onClose,
  title,
  children,
  footer,
  wide = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Capture the trigger during the render that flips `open` to true: by the
  // time effects run, autoFocus has already moved focus into the sheet.
  if (open !== wasOpenRef.current) {
    if (open) {
      const active = document.activeElement;
      triggerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    }
    wasOpenRef.current = open;
  }

  useEffect(() => {
    if (!open) return;
    const sheet = sheetRef.current;
    if (!sheet) return;
    // autoFocus already moved focus during commit; only claim focus when the
    // dialog itself has not received it.
    if (!sheet.contains(document.activeElement)) {
      focusableWithin(sheet)[0]?.focus();
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusableWithin(sheet);
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement;
      if (!(current instanceof HTMLElement) || !sheet.contains(current)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && current === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
      const trigger = triggerRef.current;
      triggerRef.current = null;
      if (trigger && trigger.isConnected) trigger.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={sheetRef}
        className={['sheet', wide ? 'sheet-wide' : ''].filter(Boolean).join(' ')}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="sheet-head">
          <h2 className="sheet-title">{title}</h2>
          <button type="button" className="btn btn-ghost btn-icon-only" aria-label="关闭" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="sheet-body">{children}</div>
        {footer ? <div className="sheet-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

/**
 * In-app confirmation for destructive or irreversible actions. `description`
 * must state the consequence; no extra always-visible copy belongs here.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  tone = 'danger',
  loading = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'primary';
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Sheet
      open={open}
      onClose={() => {
        if (!loading) onCancel();
      }}
      title={title}
      footer={
        <>
          <Button variant="plain" onClick={onCancel} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button
            variant={tone === 'danger' ? 'destructive' : 'primary'}
            loading={loading}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p>{description}</p>
    </Sheet>
  );
}

export { Fragment };
