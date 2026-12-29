import type { ReactElement, ReactNode, RefObject } from 'react';
import { useEffect, useId, useRef } from 'react';
import { useDialogFocus } from './dialogfocus';
import { OutcomeNote, type Outcome } from './Outcome';

/**
 * The frame every dialog in this panel is drawn in: the scrim, the labelled
 * modal, focus kept inside it and handed back afterwards, and Escape.
 */
export function Dialog({
  title,
  subtitle,
  wide = false,
  initialFocus,
  onEscape,
  footer,
  children,
}: {
  title: string;
  subtitle?: string;
  wide?: boolean;
  /** What to focus on the way in; the first control when left out. */
  initialFocus?: RefObject<HTMLElement | null>;
  onEscape: () => void;
  footer: ReactNode;
  children: ReactNode;
}): ReactElement {
  const titleId = useId();
  const dialogRef = useDialogFocus(initialFocus);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onEscape();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onEscape]);

  return (
    <div
      className="modal d-block"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      ref={dialogRef}
      style={{ background: 'rgba(0,0,0,0.5)' }}
    >
      <div className={`modal-dialog modal-dialog-centered${wide ? ' modal-xl' : ''}`}>
        <div className="modal-content">
          <div className="modal-header">
            <h5 className="modal-title" id={titleId}>
              {title}
            </h5>
            {subtitle ? <span className="text-muted small ms-2">{subtitle}</span> : null}
          </div>
          <div className="modal-body">{children}</div>
          <div className="modal-footer">{footer}</div>
        </div>
      </div>
    </div>
  );
}

/**
 * A dialog that asks for one thing and can be backed out of.
 *
 * Focus lands on Cancel unless told otherwise, so a stray Enter does nothing.
 * Cancel and Escape both work mid-request: closing does not stop what was
 * already sent, and the button says Close by then, but a link that drops can
 * leave a request hanging for minutes and a dialog with no way out is worse than
 * one dismissed knowingly.
 */
export function ActionDialog({
  title,
  action,
  working = 'Working…',
  variant = 'danger',
  busy,
  blocked = false,
  blockedBecause,
  initialFocus,
  outcome,
  onCancel,
  onConfirm,
  children,
}: {
  title: string;
  /** What the confirming button says, and says while it is being done. */
  action: string;
  working?: string;
  variant?: 'danger' | 'primary' | 'success' | 'warning';
  busy: boolean;
  /** True while what has been filled in could not be sent. */
  blocked?: boolean;
  blockedBecause?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  /** How the last attempt went, for a dialog that stays open to say so. */
  outcome?: Outcome;
  onCancel: () => void;
  onConfirm: () => void;
  children: ReactNode;
}): ReactElement {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      title={title}
      initialFocus={initialFocus ?? cancelRef}
      onEscape={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-secondary" ref={cancelRef} onClick={onCancel}>
            {busy ? 'Close' : 'Cancel'}
          </button>
          <button
            type="button"
            className={`btn btn-${variant}`}
            disabled={busy || blocked}
            title={blocked ? blockedBecause : undefined}
            onClick={onConfirm}
          >
            {busy ? working : action}
          </button>
        </>
      }
    >
      {children}
      {outcome ? (
        <div className={`small mt-3 ${outcome.ok ? 'text-success' : 'text-danger'}`} role="status">
          <OutcomeNote outcome={outcome} />
        </div>
      ) : null}
    </Dialog>
  );
}

/** A labelled checkbox. The label can carry markup where one word matters most. */
export function Check({
  label,
  checked,
  onChange,
  disabled,
  title,
  inputRef,
}: {
  label: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  title?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
}): ReactElement {
  const id = useId();
  return (
    <div className="form-check" title={title}>
      <input
        className="form-check-input"
        type="checkbox"
        id={id}
        ref={inputRef}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <label className="form-check-label small" htmlFor={id}>
        {label}
      </label>
    </div>
  );
}
