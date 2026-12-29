import type { ReactElement, ReactNode } from 'react';
import type { ApiError } from './api';

/** How something the operator asked for turned out. */
export type Outcome = { ok: true; message: string } | { ok: false; error: ApiError };

/**
 * A failure in full: what happened, what to do about it, and what Portainer
 * itself said.
 *
 * All three, everywhere. The plugin's paraphrase names the request; the detail
 * names the field Portainer objected to, which is the difference between "the
 * update failed with 400" and "yaml: line 5: did not find expected key".
 */
export function Failure({ error }: { error: ApiError }): ReactElement {
  return (
    <>
      <div>{error.message}</div>
      {error.hint ? <div className="small mt-1">{error.hint}</div> : null}
      {error.detail ? (
        <div className="small mt-1 font-monospace text-break" data-testid="portainer-detail">
          {error.detail}
        </div>
      ) : null}
    </>
  );
}

export function OutcomeNote({ outcome }: { outcome: Outcome }): ReactElement {
  return outcome.ok ? <div>{outcome.message}</div> : <Failure error={outcome.error} />;
}

/** A banner across the panel or a dialog, with whatever answers it on the right. */
export function Banner({
  kind,
  role = 'alert',
  onDismiss,
  action,
  children,
}: {
  kind: 'danger' | 'success' | 'warning' | 'secondary';
  role?: 'alert' | 'status';
  onDismiss?: () => void;
  action?: ReactNode;
  children: ReactNode;
}): ReactElement {
  return (
    <div
      className={`alert alert-${kind} d-flex justify-content-between align-items-start`}
      role={role}
    >
      <div>{children}</div>
      {action}
      {onDismiss ? (
        <button type="button" className="btn-close" aria-label="Dismiss" onClick={onDismiss} />
      ) : null}
    </div>
  );
}
