import type { ReactElement } from 'react';
import type { Stack } from '../types';
import { ActionDialog } from './Dialog';
import { stackActionLabel } from './stackcontrol';

/**
 * The step between clicking Stop, Redeploy or Delete on a stack and it
 * happening.
 *
 * Stopping a stack stops every container in it, and redeploying pulls the
 * images again and recreates the lot — both strictly more disruptive than
 * stopping one container, which is already asked about. So these are asked for
 * the same way, and for the same reason: the mistake worth catching is acting on
 * the wrong row, which no "are you sure?" would catch.
 */

/** The stack actions that interrupt something already running. */
export type ConfirmableStackAction = 'stop' | 'redeploy' | 'delete';

const CONSEQUENCE: Record<ConfirmableStackAction, string> = {
  stop: 'Every container in this stack stops, and its services stay down until the stack is started again.',
  redeploy:
    'The images are pulled again and every container in the stack is recreated. Its services are interrupted while that happens, and the new images are whatever the repository holds now.',
  delete:
    'Every container in this stack is removed, and the stack stops existing. This cannot be undone.',
};

export function StackConfirmDialog({
  stack,
  action,
  busy,
  onCancel,
  onConfirm,
}: {
  stack: Stack;
  action: ConfirmableStackAction;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}): ReactElement {
  return (
    <ActionDialog
      title={`${stackActionLabel(action)} ${stack.Name}?`}
      action={stackActionLabel(action)}
      working={action === 'delete' ? 'Deleting…' : 'Working…'}
      busy={busy}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <p className="mb-0">{CONSEQUENCE[action]}</p>
      {/* Portainer CE's delete takes no volume parameter, so offering the choice
          would be promising something it cannot do. */}
      {action === 'delete' ? (
        <p className="text-muted small mt-2 mb-0">
          Its volumes are left in place. Portainer CE offers no way to remove them with the stack,
          so removing them is a separate step in Portainer itself.
        </p>
      ) : null}
    </ActionDialog>
  );
}
