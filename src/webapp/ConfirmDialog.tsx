import type { ReactElement } from 'react';
import { useState } from 'react';
import type { DockerContainer } from '../types';
import {
  actionLabel,
  requiresForceToRemove,
  type ContainerAction,
  type RemoveOptions,
} from './control';
import { ActionDialog, Check } from './Dialog';
import { containerName, shortId } from './format';

/**
 * The step between clicking Stop and stopping something.
 *
 * It names the container rather than asking "are you sure?", because the
 * mistake this catches is acting on the wrong row, and a generic prompt does
 * nothing about that.
 */

export interface ConfirmRequest {
  container: DockerContainer;
  action: ContainerAction;
}

const CONSEQUENCE: Record<ContainerAction, string> = {
  start: 'It will be started.',
  stop: 'Its services stop until it is started again.',
  restart: 'Its services are interrupted while it restarts.',
  kill: 'It is sent SIGKILL immediately, with no chance to shut down cleanly.',
  pause: 'Its processes are frozen. They stop responding but keep their memory.',
  unpause: 'Its processes resume where they were frozen.',
  remove: 'The container is deleted. This cannot be undone.',
};

export function ConfirmDialog({
  request: { container, action },
  busy,
  onCancel,
  onConfirm,
}: {
  request: ConfirmRequest;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (options: RemoveOptions) => void;
}): ReactElement {
  const [force, setForce] = useState(false);
  const [removeVolumes, setRemoveVolumes] = useState(false);
  const name = containerName(container.Names);
  // Paused counts as running here: Docker will not remove either without force.
  const needsForce = requiresForceToRemove(container);

  return (
    <ActionDialog
      title={`${actionLabel(action)} ${name}?`}
      action={actionLabel(action)}
      variant={action === 'start' || action === 'unpause' ? 'success' : 'danger'}
      busy={busy}
      // Without the box ticked Docker would refuse with a 409, so the dialog
      // does not offer to send it.
      blocked={action === 'remove' && needsForce && !force}
      blockedBecause="Tick Force: Docker will not remove a container that is still running"
      onCancel={onCancel}
      onConfirm={() => onConfirm({ force, removeVolumes })}
    >
      <p className="mb-2">
        {name} <span className="text-muted small">({shortId(container.Id)})</span>
      </p>
      <p className="mb-0">{CONSEQUENCE[action]}</p>

      {action === 'remove' ? (
        <div className="mt-3">
          {needsForce ? (
            <Check
              label={`Force — the container is ${container.State} and cannot be removed otherwise`}
              checked={force}
              onChange={setForce}
            />
          ) : null}
          {/* Off by default and asked for separately: removing a container is
              recoverable, deleting its data is not. */}
          <Check
            label={
              <>
                Also delete its anonymous volumes — <strong>destroys their data</strong>
              </>
            }
            checked={removeVolumes}
            onChange={setRemoveVolumes}
          />
        </div>
      ) : null}
    </ActionDialog>
  );
}
