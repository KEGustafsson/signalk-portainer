import type { DockerContainer } from '../types';

/**
 * What the server says the panel may offer, and the rules for turning that into
 * enabled or disabled buttons.
 *
 * These rules are a mirror of the guards in the facade, never a substitute:
 * every one of them is enforced again server-side. Their job here is to explain
 * — a disabled button says why, instead of a click ending in a 403.
 */

interface ControlSelf {
  identified: boolean;
  shortId?: string;
  warning?: string;
}

/** Whether this server can serve a console at all, and why not when it cannot. */
interface ControlConsole {
  available: boolean;
  reason?: string;
}

export interface ControlState {
  allowPutControl: boolean;
  allowDestructive: boolean;
  allowSelfManagement: boolean;
  console: ControlConsole;
  self: ControlSelf;
  /** The environment the plugin works against, when one has been chosen. */
  environment?: number;
}

/**
 * The facade's answer, made safe to read.
 *
 * The panel is one component in someone else's admin UI: a partial body, or a
 * proxy answering with something else entirely, must not take the page down.
 * Anything missing reads as "not allowed", which is the safe direction.
 */
export function normalizeControl(body: unknown): ControlState | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const raw = body as Record<string, unknown>;
  const self = (typeof raw.self === 'object' && raw.self !== null ? raw.self : {}) as Record<
    string,
    unknown
  >;
  // An older plugin build, or a server that answered without this field, is
  // read as "no console" — the safe direction, and the same one an older
  // Signal K server produces on purpose.
  const console = (
    typeof raw.console === 'object' && raw.console !== null ? raw.console : {}
  ) as Record<string, unknown>;
  const environment = (raw.environment as { id?: unknown } | null | undefined)?.id;
  return {
    allowPutControl: raw.allowPutControl === true,
    allowDestructive: raw.allowDestructive === true,
    allowSelfManagement: raw.allowSelfManagement === true,
    console: {
      available: console.available === true,
      ...(typeof console.reason === 'string' ? { reason: console.reason } : {}),
    },
    self: {
      identified: self.identified === true,
      shortId: typeof self.shortId === 'string' ? self.shortId : undefined,
      warning: typeof self.warning === 'string' ? self.warning : undefined,
    },
    ...(typeof environment === 'number' ? { environment } : {}),
  };
}

export type ContainerAction =
  'start' | 'stop' | 'restart' | 'kill' | 'pause' | 'unpause' | 'remove';

export interface ActionState {
  enabled: boolean;
  /** Why it is disabled, shown as the button's tooltip. */
  reason?: string;
}

const LABELS: Record<ContainerAction, string> = {
  start: 'Start',
  stop: 'Stop',
  restart: 'Restart',
  kill: 'Kill',
  pause: 'Pause',
  unpause: 'Resume',
  remove: 'Remove',
};

export function actionLabel(action: ContainerAction): string {
  return LABELS[action];
}

/** Whether this row is the container Signal K itself runs in. */
export function isSelfRow(control: ControlState | undefined, containerId: string): boolean {
  const known = control?.self.shortId;
  if (!known || !control?.self.identified) return false;
  return containerId.toLowerCase().startsWith(known.toLowerCase());
}

/**
 * Docker refuses to remove a container that is not fully stopped — paused
 * counts as running to the daemon — so those removals need force. The dialog
 * and the button share this rule rather than each deciding for itself.
 */
export function requiresForceToRemove(container: DockerContainer): boolean {
  return (
    container.State === 'running' ||
    container.State === 'restarting' ||
    container.State === 'paused'
  );
}

/**
 * Which actions are worth showing for a container in this state.
 *
 * A stopped container has nothing to stop or kill, and offering it reads as a
 * bug rather than as a safeguard. Restart is offered only for a running
 * container for the same reason: Docker would start a stopped one, which is not
 * what the word says.
 *
 * A paused container is running, so Start would be refused as "already
 * started" and Kill as "unpause it first". What it actually needs is Resume,
 * which is offered first because it is the way out of the paused state.
 */
export function actionsFor(container: DockerContainer): ContainerAction[] {
  switch (container.State) {
    case 'running':
      return ['stop', 'restart', 'pause', 'kill', 'remove'];
    // Docker will not freeze a container that is between two starts.
    case 'restarting':
      return ['stop', 'restart', 'kill', 'remove'];
    case 'paused':
      return ['unpause', 'stop', 'restart', 'remove'];
    default:
      return ['start', 'remove'];
  }
}

/** What the configuration rules out by itself, before any one row is looked at. */
function configured(control: ControlState | undefined, destructive: boolean): ActionState {
  if (!control) {
    return { enabled: false, reason: 'Waiting for the plugin to report what is allowed' };
  }
  if (!control.allowPutControl) {
    return {
      enabled: false,
      reason:
        'Container control is disabled — enable "Allow Signal K PUT control" in the plugin configuration',
    };
  }
  if (destructive && !control.allowDestructive) {
    return {
      enabled: false,
      reason:
        'Destructive operations are disabled — enable "Allow destructive operations" in the plugin configuration',
    };
  }
  return { enabled: true };
}

/** Whether an action may be offered, and the reason when it may not. */
export function actionState(
  control: ControlState | undefined,
  container: DockerContainer,
  action: ContainerAction,
): ActionState {
  const allowed = configured(control, action === 'remove');
  if (!allowed.enabled) return allowed;
  if (isSelfRow(control, container.Id) && !control?.allowSelfManagement) {
    return {
      enabled: false,
      reason:
        'This is the container running Signal K; acting on it would stop this page. Enable "Allow managing the Signal K container itself" to override',
    };
  }
  return { enabled: true };
}

/**
 * Actions that interrupt something already running need a confirmation step.
 * Starting a container does not: it is the one action whose worst case is that
 * nothing happens.
 */
export function needsConfirmation(action: ContainerAction): boolean {
  // Resuming a paused container is the same kind of act as starting a stopped
  // one: the worst case is that nothing happens.
  return action !== 'start' && action !== 'unpause';
}

/** Bootstrap button styling: destructive actions must not look routine. */
export function actionVariant(action: ContainerAction): string {
  switch (action) {
    case 'start':
    case 'unpause':
      return 'outline-success';
    case 'kill':
    case 'remove':
      return 'outline-danger';
    default:
      return 'outline-secondary';
  }
}

type ImageAction = 'remove' | 'prune';

const IMAGE_LABELS: Record<ImageAction, string> = {
  remove: 'Delete',
  prune: 'Reclaim space',
};

export function imageActionLabel(action: ImageAction): string {
  return IMAGE_LABELS[action];
}

/**
 * What an image reference may look like, mirroring the facade's own rule.
 *
 * Duplicated deliberately, as the stack-name rule is: the facade is the
 * authority and refuses the same shapes, but a round trip to be told the
 * reference has a space in it is a worse way to learn it than the box saying
 * so as it is typed.
 */
const IMAGE_REFERENCE =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::\d+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

/** Why this reference would be refused, or undefined when it would not be. */
export function imageReferenceProblem(reference: string): string | undefined {
  const trimmed = reference.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > 255) return 'Too long to be an image name';
  if (!IMAGE_REFERENCE.test(trimmed)) {
    return 'A name like ghcr.io/owner/app, with an optional :tag or @sha256: digest';
  }
  return undefined;
}

/**
 * Whether the panel may offer to fetch an image.
 *
 * Control, but not destructive: a pull adds and removes nothing. The old image
 * stays until something prunes it, so the one cost is a boat's bandwidth —
 * which is why it is offered wherever control is, and refused where it is not.
 */
export function imagePullState(control: ControlState | undefined): ActionState {
  return configured(control, false);
}

/**
 * Whether the panel may offer to change the images, and why not when it may
 * not.
 *
 * One rule for both actions, because both are the same act at different
 * widths: something the daemon is holding stops being there. Neither depends
 * on which image it is — self-protection has nothing to say here, since Docker
 * itself refuses to remove an image a container is using, the Signal K one
 * included.
 */
export function imageActionState(control: ControlState | undefined): ActionState {
  return configured(control, true);
}

/** What a prune should reach for: untagged layers, or every unused image. */
export interface PruneOptions {
  all: boolean;
}

/**
 * The facade call behind an image action.
 *
 * The reference is encoded whole rather than by segment: a tag carries slashes
 * and a colon — `ghcr.io/owner/name:1.2` — and every one of them has to reach
 * the route as part of one path parameter rather than as more path.
 */
export function imageRequest(
  action: 'remove',
  reference: string,
): { method: 'DELETE'; path: string };
export function imageRequest(
  action: 'prune',
  options: PruneOptions,
): { method: 'POST'; path: string };
export function imageRequest(
  action: ImageAction,
  subject: string | PruneOptions,
): { method: 'POST' | 'DELETE'; path: string } {
  if (action === 'remove' && typeof subject === 'string') {
    return { method: 'DELETE', path: `/images/${encodeURIComponent(subject)}` };
  }
  // `all` is read rather than assumed even here: the wide prune is the one
  // that can take away an image a rollback needed, and defaulting to it
  // because an argument arrived in an unexpected shape is not a default worth
  // having.
  const all = typeof subject === 'object' && subject.all === true;
  return { method: 'POST', path: `/images/prune?all=${all ? 'true' : 'false'}` };
}

export interface RemoveOptions {
  force: boolean;
  removeVolumes: boolean;
}

/** The facade path for an action, with removal's options made explicit. */
export function actionRequest(
  containerId: string,
  action: ContainerAction,
  options: RemoveOptions = { force: false, removeVolumes: false },
): { method: 'POST' | 'DELETE'; path: string } {
  const id = encodeURIComponent(containerId);
  if (action !== 'remove') return { method: 'POST', path: `/containers/${id}/${action}` };
  return {
    method: 'DELETE',
    path: `/containers/${id}?force=${options.force}&removeVolumes=${options.removeVolumes}`,
  };
}
