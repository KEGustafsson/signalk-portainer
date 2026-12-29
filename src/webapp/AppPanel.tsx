import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Capabilities,
  DockerContainer,
  DockerDiskUsage,
  DockerImage,
  DockerNetwork,
  DockerNode,
  DockerService,
  DockerVolume,
  Stack,
} from '../types';
import { apiChange, apiGet, apiSend, asApiError, isAbort, type ApiError, type Change } from './api';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog';
import { ConsoleDialog } from './ConsoleDialog';
import { ImageDeleteDialog } from './ImageDeleteDialog';
import { ImagePruneDialog } from './ImagePruneDialog';
import { ImagePullDialog } from './ImagePullDialog';
import { LogViewer } from './LogViewer';
import { Banner, Failure, OutcomeNote, type Outcome } from './Outcome';
import { PanelBoundary } from './PanelBoundary';
import { StackAutoUpdateDialog } from './StackAutoUpdateDialog';
import { StackConfirmDialog, type ConfirmableStackAction } from './StackConfirmDialog';
import { StackEditor, type StackTarget } from './StackEditor';
import { STACK_CONTROL_DISABLED, normalizeStacks, type StackAction } from './stackcontrol';
import {
  actionLabel,
  actionRequest,
  imageActionLabel,
  imageActionState,
  imagePullState,
  imageRequest,
  needsConfirmation,
  normalizeControl,
  type ContainerAction,
  type ControlState,
  type RemoveOptions,
} from './control';
import { containerName, formatBytes, imageUsers, reclaimableImageBytes, shortId } from './format';
import {
  ContainersTable,
  EnvironmentsTable,
  GatedButton,
  ImagesTable,
  NetworksTable,
  NodesTable,
  ServicesTable,
  StacksTable,
  VolumesTable,
  stackKey,
  type ContainerActionsProps,
  type EnvironmentActionsProps,
  type EnvironmentRow,
  type ImageActionsProps,
  type StackActionsProps,
} from './tables';

const POLL_INTERVAL_MS = 10_000;

/**
 * How far the poll backs off while reads are failing, and the ceiling it
 * stops at.
 *
 * A Portainer that is down is down for minutes, not milliseconds, and every
 * open admin tab was asking it again every ten seconds — on a boat's server,
 * with a shore instance over a metered link, for as long as the tab stayed
 * open.
 */
const POLL_BACKOFF_CEILING_MS = 60_000;

/**
 * What is busy when it is not a row. Every other id in that set is a container's
 * or an image's — hex, or `sha256:` and hex — or a stack's under `stackKey`, so
 * nothing can collide with these.
 */
const PRUNE = 'images:prune';
const PULL = 'images:pull';
const SWITCHING = 'environment:switch';

/** The dialog that is open. One at a time, since each covers the panel. */
type OpenDialog =
  | { kind: 'logs' | 'console'; container: DockerContainer }
  | { kind: 'container'; request: ConfirmRequest }
  | { kind: 'editor'; target: StackTarget }
  | { kind: 'stack'; stack: Stack; action: ConfirmableStackAction }
  | { kind: 'autoupdate'; stack: Stack }
  | { kind: 'image'; image: DockerImage }
  | { kind: 'prune' | 'pull' };

/** Something to change, and what the panel does around it. */
interface Operation {
  change: Change;
  /** What is held busy until it is over; see `busyIds`. */
  key: string;
  /** What to say once it worked. */
  done: (body: unknown) => string;
  /** The dialog it was asked from. */
  from?: OpenDialog;
  /**
   * Whether that dialog outlives the answer, and so shows it. One that only asked
   * for confirmation has nothing left to say either way.
   */
  stays?: 'on failure' | 'always';
  /** Whether it changes what the images cost. */
  usage?: boolean;
}

interface InstanceSummary {
  name: string;
  isDefault: boolean;
  /**
   * Where this Portainer answers, as the plugin is configured to reach it.
   * Reported by `/instances` already; read here so a webhook URL can be shown
   * in full rather than as an id the operator has to assemble a URL from.
   */
  baseUrl?: string;
}

type TabId =
  | 'environments'
  | 'containers'
  | 'stacks'
  | 'images'
  | 'volumes'
  | 'networks'
  | 'services'
  | 'nodes';

interface TabSpec {
  id: TabId;
  label: string;
  path: string;
  /** Only shown when the environment is a swarm. */
  swarmOnly?: boolean;
}

const TABS: TabSpec[] = [
  { id: 'environments', label: 'Environments', path: '/environments' },
  { id: 'containers', label: 'Containers', path: '/containers?all=true' },
  { id: 'stacks', label: 'Stacks', path: '/stacks' },
  { id: 'images', label: 'Images', path: '/images' },
  { id: 'volumes', label: 'Volumes', path: '/volumes' },
  { id: 'networks', label: 'Networks', path: '/networks' },
  { id: 'services', label: 'Services', path: '/swarm/services', swarmOnly: true },
  { id: 'nodes', label: 'Nodes', path: '/swarm/nodes', swarmOnly: true },
];

/** Where the panel opens, and where it falls back to. */
const LANDING_TAB: TabId = 'environments';

/** The one panel every tab draws into, named so each tab can point at it. */
const TAB_PANEL_ID = 'portainer-tabpanel';

function tabButtonId(id: TabId): string {
  return `portainer-tab-${id}`;
}

/** Shapes returned by the facade for each tab. */
interface TabPayload {
  environments?: EnvironmentRow[];
  /** Only from /environments: which one this instance is working against. */
  selected?: number | null;
  /**
   * Only from /environments: why there is no selection when the operator
   * made one. A saved id that Portainer no longer has is the usual reason.
   */
  warning?: string;
  containers?: DockerContainer[];
  stacks?: Stack[];
  images?: DockerImage[];
  volumes?: DockerVolume[];
  networks?: DockerNetwork[];
  services?: DockerService[];
  nodes?: DockerNode[];
}

/**
 * The panel, wrapped so a render failure stays inside it rather than taking
 * the Signal K admin UI down with it.
 */
export default function AppPanel(): ReactElement {
  return (
    <PanelBoundary>
      <Panel />
    </PanelBoundary>
  );
}

function Panel(): ReactElement {
  const [instances, setInstances] = useState<InstanceSummary[]>([]);
  const [instance, setInstance] = useState<string | undefined>(undefined);
  const [environments, setEnvironments] = useState<EnvironmentRow[]>([]);
  // null is a real state, not "not loaded yet": Portainer has several
  // environments and nobody has chosen one. undefined means the question has
  // not been asked yet.
  const [environment, setEnvironment] = useState<number | null | undefined>(undefined);
  const [capabilities, setCapabilities] = useState<Capabilities | undefined>(undefined);
  // The environments are the landing page: which Docker host the panel is
  // about is the first thing an operator needs to see, and on a Portainer with
  // several it is the first thing they have to answer.
  const [tab, setTab] = useState<TabId>(LANDING_TAB);
  const [payload, setPayload] = useState<TabPayload>({});
  const [error, setError] = useState<ApiError | undefined>(undefined);
  // Kept apart from `error` for the reason the panel keeps every other outcome
  // apart from it: `load` clears `error` on its next success, and the reads
  // that set this one are not the reads `load` makes. A refused environment
  // switch cleared by a poll is the worst case — the poll succeeded against
  // the environment the operator failed to leave, so the banner disappears,
  // the selection has not moved, and the switch reads as having worked.
  const [setupError, setSetupError] = useState<ApiError | undefined>(undefined);
  /**
   * What the server said about a choice it could not honour: a saved
   * environment id that no longer exists, or a selection it could not
   * persist. Kept apart from the errors because neither stops the panel
   * working — they only say that something will not be as the operator
   * expects.
   */
  const [environmentWarning, setEnvironmentWarning] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [control, setControl] = useState<ControlState | undefined>(undefined);
  const [dialog, setDialog] = useState<OpenDialog | undefined>(undefined);
  /**
   * How the last thing the operator asked for turned out, and the dialog that is
   * to say so. While that dialog is open the answer belongs beside what caused
   * it; otherwise, or once it has been closed, it belongs on the page.
   *
   * Kept apart from `error`: the poll clears that one on its next success, and a
   * refused action is exactly what the operator still needs to read.
   */
  const [result, setResult] = useState<{ outcome: Outcome; from?: OpenDialog } | undefined>(
    undefined,
  );
  /**
   * Everything a request is currently in flight for.
   *
   * A set rather than one id: two actions can be in flight at once — start
   * one container, then another — and a single slot meant the first to
   * finish re-enabled the second's buttons while its request was still open,
   * so a second press re-sent it. Restart and Kill are not idempotent.
   */
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const startBusy = useCallback((id: string) => {
    setBusyIds((current) => new Set(current).add(id));
  }, []);
  const endBusy = useCallback((id: string) => {
    setBusyIds((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }, []);
  const switching = busyIds.has(SWITCHING);
  // Docker's account of what the images cost, read only while the Images tab
  // is open.
  const [usage, setUsage] = useState<DockerDiskUsage | undefined>(undefined);

  /**
   * Counts the times the panel has moved to another Portainer or environment.
   *
   * Everything a request writes when it finishes describes where it was sent: a
   * result, the dialog it closes, the busy mark it lifts. One that comes back to
   * a different epoch describes somewhere the operator has left, and is dropped —
   * otherwise it could clear state belonging to something started since,
   * re-enabling a button whose request is still open.
   */
  const epoch = useRef(0);
  // Keeps a slow response from overwriting the results of a later request when
  // the operator switches tab or instance while one is still in flight.
  const requestSeq = useRef(0);
  // The same guard for /df, which needs its own: a prune reads it while the
  // read the tab started may still be open, and that one predates the prune.
  const usageSeq = useRef(0);
  // A stalled request would otherwise stay open while every poll starts
  // another, so each new request cancels the one before it.
  const inFlight = useRef<AbortController | undefined>(undefined);
  const activeTab = useMemo(
    () => TABS.find((candidate) => candidate.id === tab) ?? TABS[0]!,
    [tab],
  );

  /**
   * The tab and the environment on screen, readable from inside a request that
   * was started over different ones.
   *
   * An action's refresh runs the `load` of the render it was started from,
   * which is bound to the tab that was open then. After a switch that read
   * the old tab's path, aborted the new tab's request and painted its answer
   * under the new tab's heading — "No containers" for a table that had
   * plenty.
   */
  const onScreen = useRef({ tab: activeTab, environment });
  useEffect(() => {
    onScreen.current = { tab: activeTab, environment };
  });

  /**
   * Several environments, none chosen. Distinct from "still loading": the
   * panel has an answer, and the answer is that the operator has to pick.
   */
  const needsEnvironment = environment === null && environments.length > 1;

  /** The environment in use, once there is one and its row has been read. */
  const chosen = environments.find((entry) => entry.id === environment);

  const visibleTabs = useMemo(
    () => TABS.filter((candidate) => !candidate.swarmOnly || capabilities?.swarm),
    [capabilities],
  );

  useEffect(() => {
    let cancelled = false;
    apiGet<{ instances: InstanceSummary[] }>('/instances')
      .then((body) => {
        if (cancelled) return;
        setInstances(body.instances);
        setInstance(body.instances.find((entry) => entry.isDefault)?.name);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setSetupError(asApiError(cause));
        // Nothing else will run: every read below waits on an instance. Left
        // true, the panel sits under "Loading…" forever beside an error that
        // says it has already given up.
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Read on its own rather than with the tab payload: every other read needs a
   * chosen environment, and this is the one that lets the operator choose.
   */
  const loadEnvironments = useCallback(
    async (signal?: AbortSignal, wanted: () => boolean = () => true): Promise<void> => {
      const body = await apiGet<{
        environments: EnvironmentRow[];
        selected: number | null;
        warning?: string;
      }>('/environments', instance, signal);
      // An answer belonging to an instance the operator has already left must
      // not paint the picker: the header would name the wrong Docker host, and
      // the Environments tab would then offer the other instance's ids —
      // pressing one sends that id to this instance.
      if (!wanted()) return;
      // Through the same guard the rest of the panel reads rows with: `??`
      // stops at null and undefined, and a truthy non-array walks straight into
      // `rows.map` during render.
      setEnvironments(rowsOf(body.environments));
      // `?? null` rather than leaving it undefined: undefined means "not asked
      // yet" and holds the panel back, and an answer that omits the field would
      // otherwise hold it back for good.
      setEnvironment(body.selected ?? null);
      setEnvironmentWarning(typeof body.warning === 'string' ? body.warning : undefined);
    },
    [instance],
  );

  useEffect(() => {
    if (instances.length === 0) return;
    let cancelled = false;
    // Cancelled as well as guarded: a read left open against the instance the
    // operator has left is one more request the browser is waiting on.
    const controller = new AbortController();
    loadEnvironments(controller.signal, () => !cancelled)
      .then(() => {
        if (!cancelled) setSetupError(undefined);
      })
      .catch((cause: unknown) => {
        if (cancelled || isAbort(cause)) return;
        setSetupError(asApiError(cause));
        // Not left as undefined: that state stops the panel from loading
        // anything, and a picker that could not be read is no reason to keep the
        // rest of it dark. The tab read runs and reports whatever is really
        // wrong.
        setEnvironment(null);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [loadEnvironments, instances.length]);

  useEffect(() => {
    if (instances.length === 0) return;
    // docker/info is read through the environment, so it has nothing to answer
    // while the choice is still open.
    if (environment === undefined || needsEnvironment) return;
    let cancelled = false;
    apiGet<{ capabilities: Capabilities }>('/capabilities', instance)
      .then((body) => {
        if (!cancelled) setCapabilities(body.capabilities);
      })
      .catch(() => {
        // A capability probe failure is not fatal: it only hides the swarm
        // tabs, and the tab fetch below will surface the real error.
        if (!cancelled) setCapabilities(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [instance, instances.length, environment, needsEnvironment]);

  /**
   * Leaves the Portainer or environment on screen.
   *
   * A container id, a stack id and an image id belong to where they came from, so
   * whatever is open over one closes, every request still out is retired, and the
   * rows go: read against the next one they would be actively misleading.
   */
  const leave = useCallback((): void => {
    epoch.current += 1;
    setDialog(undefined);
    setResult(undefined);
    setBusyIds(new Set());
    setUsage(undefined);
    setPayload({});
    setError(undefined);
    setEnvironmentWarning(undefined);
    setLoading(true);
  }, []);

  /**
   * What the server currently allows, re-read on every tick.
   *
   * Read once per instance, an open panel never learned that control had
   * been enabled in the plugin configuration: every button stayed inert
   * until the page was reloaded. This is a read of the plugin's own parsed
   * configuration, with no Portainer call behind it.
   */
  const loadControl = useCallback(async (): Promise<void> => {
    const began = epoch.current;
    // Without an answer the panel offers nothing rather than guessing: the
    // buttons stay disabled and say they are waiting on the plugin.
    const answer = await apiGet<unknown>('/control', instance).then(
      normalizeControl,
      () => undefined,
    );
    if (began !== epoch.current) return;
    setControl(answer);
    // Someone else has switched it. What is on screen, and whatever is open over
    // it, belongs to an environment the plugin no longer works against.
    const theirs = answer?.environment;
    const ours = onScreen.current.environment;
    if (theirs === undefined || typeof ours !== 'number' || theirs === ours) return;
    leave();
    const moved = epoch.current;
    setEnvironment(theirs);
    await loadEnvironments(undefined, () => moved === epoch.current).catch(() => undefined);
    // Said, because it took with it whatever was open: a shell, or a file half
    // edited, that nobody here asked to close.
    if (moved === epoch.current) {
      setEnvironmentWarning(
        'The environment was switched from somewhere else, so anything open here was closed',
      );
    }
  }, [instance, leave, loadEnvironments]);

  const load = useCallback(async (): Promise<boolean> => {
    // The tab as it is now, not as it was when this callback was created.
    const target = onScreen.current.tab;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const seq = (requestSeq.current += 1);
    try {
      const body = await apiGet<TabPayload>(target.path, instance, controller.signal);
      if (seq !== requestSeq.current) return true;
      setPayload(body);
      // This tab reads the very list the choice is made from, so one read keeps
      // both current: an environment that goes down, or a choice made from
      // another browser, shows up without a second request.
      if (target.id === 'environments') {
        setEnvironments(rowsOf(body.environments));
        setEnvironment(body.selected ?? null);
        setEnvironmentWarning(typeof body.warning === 'string' ? body.warning : undefined);
      }
      setError(undefined);
      return true;
    } catch (cause) {
      // A cancelled request is expected, not a failure to report.
      if (isAbort(cause) || seq !== requestSeq.current) return true;
      setError(asApiError(cause));
      return false;
    } finally {
      if (seq === requestSeq.current) {
        inFlight.current = undefined;
        // One that was called off has answered nothing: what is on screen is
        // still what it was asked to replace.
        if (!controller.signal.aborted) setLoading(false);
      }
    }
  }, [instance]);

  /**
   * Docker's own figures for the images: what the layers cost, and which of
   * them a container is holding.
   *
   * Read on its own rather than with the tab payload, and deliberately not on
   * the ten-second poll: /system/df walks the layer store, which on the SD
   * card of a Raspberry Pi is seconds of work every time. Once when the tab is
   * opened and again after a prune are the two moments the number is being
   * read, so they are the two times it is asked for.
   */
  const loadUsage = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      const seq = (usageSeq.current += 1);
      try {
        const body = await apiGet<{ df?: DockerDiskUsage }>('/df', instance, signal);
        // A read this one overtook is a read of the state before: the tab's
        // opening /df can land after the prune's, and letting it through puts
        // the pre-prune total and its badges back over what the prune freed.
        if (seq !== usageSeq.current) return;
        setUsage(body.df);
      } catch {
        // Deliberately silent. Nothing is offered on the strength of this read
        // — without it the summary says so and the rows carry no badge — and
        // the tab's own read is what reports a Portainer that is really down.
      }
    },
    [instance],
  );

  useEffect(() => {
    if (tab !== 'images' || instances.length === 0) return;
    // Same gate the tab read is under: /system/df goes through the environment,
    // so it has nothing to answer while the choice is still open.
    if (environment === undefined || needsEnvironment) return;
    const controller = new AbortController();
    // Cleared first: a figure from the instance or environment just left would
    // otherwise sit under the new one's rows until this read lands.
    setUsage(undefined);
    void loadUsage(controller.signal);
    return () => {
      controller.abort();
      // The abort only reaches this read. A prune's /df carries no signal, so
      // retiring the sequence is what stops one that is still open from
      // answering for the instance or tab the operator has just left.
      usageSeq.current += 1;
    };
  }, [tab, instances.length, environment, needsEnvironment, loadUsage]);

  useEffect(() => {
    if (instances.length === 0) return;
    // Every other tab read is scoped to an environment, so polling while the
    // choice is still open only produces the same refusal ten seconds apart.
    // The Environments tab is the exception, and the way out: it is the list
    // the choice is made from. A resolved-to-nothing environment with nothing
    // to choose from is a different thing entirely, and is left to the tab
    // read so the real error is the one that surfaces.
    // Still loading, and it must keep saying so: the answer to "which
    // environment" has not arrived, so a table drawn now would show "No
    // containers" — which reads as a Docker host with nothing on it rather
    // than as a slow link, and there is no way for the operator to tell those
    // two apart afterwards. Nor while a switch is in flight, which ends in a
    // read of its own.
    if (environment === undefined || switching) return;
    if (needsEnvironment && tab !== LANDING_TAB) {
      // This one really has finished: the panel has its answer, and the answer
      // is that the operator has to choose before anything can be read.
      setLoading(false);
      return;
    }
    setLoading(true);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = POLL_INTERVAL_MS;

    /**
     * One tick, and the next one scheduled from what this one cost.
     *
     * A fixed interval that aborted its own predecessor could never report a
     * backend that had stopped answering: every read was cancelled by the
     * next before its own deadline could fire, so the panel sat under
     * "Loading…" with no error, asking again forever. A tick that finds a
     * read still in flight now leaves it alone and lets the deadline in
     * `api.ts` turn it into a real failure — and a failure slows the next
     * one down instead of hammering a Portainer that is down.
     */
    const tick = async (): Promise<void> => {
      if (stopped) return;
      if (document.hidden || inFlight.current) {
        schedule(delay);
        return;
      }
      // The control read rides along with the poll: it is a read of the
      // plugin's own configuration, so it costs nothing upstream.
      void loadControl();
      const ok = await load();
      delay = ok
        ? POLL_INTERVAL_MS
        : Math.min(POLL_BACKOFF_CEILING_MS, Math.max(POLL_INTERVAL_MS, delay * 2));
      schedule(delay);
    };

    function schedule(after: number): void {
      if (stopped) return;
      // Whatever was pending is dropped first. A tab becoming visible while a
      // read was in flight scheduled one tick, and the read finishing
      // scheduled another; only the second was ever cancellable, so each such
      // switch left another chain polling and the backoff counted for nothing.
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void tick();
      }, after);
    }

    void (async () => {
      // The first read of both, before any tick: what the server allows is
      // what decides whether a row's buttons are offered at all, and waiting
      // a whole interval for it left every button inert on arrival.
      void loadControl();
      await load();
      schedule(delay);
    })();

    // A hidden tab stops asking, and asks once the moment it is looked at
    // again rather than waiting out the delay it stopped on.
    const onVisible = (): void => {
      if (stopped || document.hidden) return;
      if (timer) clearTimeout(timer);
      delay = POLL_INTERVAL_MS;
      void tick();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      // Unmounting or switching away must not leave a request open.
      inFlight.current?.abort();
    };
  }, [load, loadControl, instances.length, environment, needsEnvironment, switching, tab]);

  /**
   * Opens a dialog over a clean slate: what the last one left to say has been
   * read, or is about something else.
   */
  const open = useCallback((next: OpenDialog): void => {
    setResult(undefined);
    setDialog(next);
  }, []);

  /** Closes the dialog, taking with it only what it was itself showing. */
  const close = useCallback((): void => {
    setResult((held) => (held?.from && held.from === dialog ? undefined : held));
    setDialog(undefined);
  }, [dialog]);

  /**
   * Sends one change and accounts for it: busy while it runs, its outcome said
   * where the operator is looking, and the table read again afterwards.
   *
   * Every change the panel makes goes through here, so that what happens when an
   * answer comes back late — to a dialog since closed, or to another Portainer —
   * is decided once.
   */
  const run = useCallback(
    async ({ change, key, done, from, stays, usage: counts }: Operation): Promise<void> => {
      const began = epoch.current;
      startBusy(key);
      setResult(undefined);
      let outcome: Outcome;
      try {
        const body = await apiChange(change, instance);
        // The facade says here what a success did not do: a prune this Portainer
        // ignores, a schedule it keeps elsewhere.
        const warning = (body as { warning?: unknown } | undefined)?.warning;
        const message = done(body);
        outcome = {
          ok: true,
          message: typeof warning === 'string' ? `${message}. ${warning}` : message,
        };
      } catch (cause) {
        outcome = { ok: false, error: asApiError(cause) };
      }
      if (began !== epoch.current) return;

      const kept = stays === 'always' || (stays === 'on failure' && !outcome.ok);
      // Only the dialog that asked: another may have been opened since, for
      // something nobody has confirmed yet.
      if (!kept) setDialog((current) => (current === from ? undefined : current));
      setResult({ outcome, ...(kept && from ? { from } : {}) });
      if (outcome.ok) {
        // Straight to a fresh read: the table is the confirmation that it
        // worked, and the 10s poll is too slow to feel like one. Then what the
        // images cost, which read first would report the state before.
        await load();
        if (counts) await loadUsage();
      } else if (outcome.error.status === 403) {
        // A refusal means the rules changed under the panel, so what it may
        // offer is read again rather than left showing buttons that do nothing.
        void loadControl();
      }
      if (began === epoch.current) endBusy(key);
    },
    [endBusy, instance, load, loadControl, loadUsage, startBusy],
  );

  const runContainer = useCallback(
    ({ container, action }: ConfirmRequest, options: RemoveOptions, from?: OpenDialog): void => {
      void run({
        change: actionRequest(container.Id, action, options),
        key: container.Id,
        done: () => `${actionLabel(action)} ${containerName(container.Names)}: done`,
        from,
      });
    },
    [run],
  );

  const requestAction = useCallback(
    (container: DockerContainer, action: ContainerAction): void => {
      const request = { container, action };
      if (needsConfirmation(action)) open({ kind: 'container', request });
      else runContainer(request, { force: false, removeVolumes: false });
    },
    [open, runContainer],
  );

  const runStack = useCallback(
    (stack: Stack, action: 'start' | ConfirmableStackAction, from?: OpenDialog): void => {
      // Spelled out rather than derived: "start" + "ped" is not a word.
      const done = { start: 'started', stop: 'stopped', redeploy: 'redeployed', delete: 'deleted' };
      void run({
        change:
          action === 'delete'
            ? { method: 'DELETE', path: `/stacks/${stack.Id}` }
            : { method: 'POST', path: `/stacks/${stack.Id}/${action}` },
        key: stackKey(stack.Id),
        done: () => `${stack.Name}: ${done[action]}`,
        from,
      });
    },
    [run],
  );

  const requestStackAction = useCallback(
    (stack: Stack, action: StackAction): void => {
      switch (action) {
        case 'edit':
          return open({ kind: 'editor', target: { kind: 'existing', stack } });
        case 'autoupdate':
          return open({ kind: 'autoupdate', stack });
        // The exception, as it is for a container: its worst case is that
        // nothing happens.
        case 'start':
          return runStack(stack, action);
        default:
          return open({ kind: 'stack', stack, action });
      }
    },
    [open, runStack],
  );

  // A tab that disappears (swarm turned off) must not leave a blank panel.
  useEffect(() => {
    if (!visibleTabs.some((candidate) => candidate.id === tab)) setTab(LANDING_TAB);
  }, [visibleTabs, tab]);

  /** Switches Portainer. Nothing read from the last one says anything about the next. */
  const selectInstance = useCallback(
    (name: string) => {
      leave();
      // All of it in the same update as the instance itself: a render that paired
      // the new name with the old rows, or the old environments, would offer
      // buttons that send one Portainer's ids to another.
      setEnvironment(undefined);
      setEnvironments([]);
      setSetupError(undefined);
      setControl(undefined);
      setCapabilities(undefined);
      setInstance(name);
    },
    [leave],
  );

  /**
   * Switches the environment this instance works against. Saved server-side
   * rather than held in this tab: the delta poller and the watchdog work
   * against the same client, and a choice only the browser knew about would
   * leave them publishing nothing.
   */
  const selectEnvironment = useCallback(
    async (id: number): Promise<void> => {
      leave();
      const began = epoch.current;
      const wanted = (): boolean => began === epoch.current;
      startBusy(SWITCHING);
      setSetupError(undefined);
      try {
        const answer = await apiSend<{ warning?: string }>(
          'PUT',
          '/environment',
          instance,
          undefined,
          { id },
        );
        if (!wanted()) return;
        setEnvironment(id);
        await loadEnvironments(undefined, wanted);
        // After the re-read, which carries no warning of its own and would
        // otherwise clear this one. Live either way; only its survival across
        // a restart is at stake, and an operator who is not told assumes it
        // was saved.
        if (wanted() && typeof answer?.warning === 'string') setEnvironmentWarning(answer.warning);
      } catch (cause) {
        // Into the setup sink, never into `error`: the next poll succeeds
        // against the environment that was never left, and would clear a
        // refusal the operator has to see.
        if (wanted()) setSetupError(asApiError(cause));
      } finally {
        if (wanted()) endBusy(SWITCHING);
      }
    },
    [endBusy, instance, leave, loadEnvironments, startBusy],
  );

  /**
   * The arrow keys, Home and End across the tab strip.
   *
   * The strip holds one tab stop, so moving the selection has to carry focus
   * with it — otherwise focus is left on a tab that is no longer selected and
   * no longer in the tab order. The element is focused before the state
   * changes, while it is certainly still on screen.
   */
  const onTabKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>): void => {
      const at = visibleTabs.findIndex((candidate) => candidate.id === tab);
      if (at < 0) return;
      const last = visibleTabs.length - 1;
      const to =
        event.key === 'ArrowRight'
          ? (at + 1) % visibleTabs.length
          : event.key === 'ArrowLeft'
            ? (at + last) % visibleTabs.length
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? last
                : undefined;
      const next = to === undefined ? undefined : visibleTabs[to];
      if (!next) return;
      event.preventDefault();
      document.getElementById(tabButtonId(next.id))?.focus();
      setTab(next.id);
    },
    [tab, visibleTabs],
  );

  /** The outcome the open dialog is to show; on the page otherwise. */
  const said = dialog && result?.from === dialog ? result.outcome : undefined;

  const drawDialog = (): ReactElement | null => {
    switch (dialog?.kind) {
      // Keyed by container, both of these: opening a different one starts over
      // rather than reusing this one's buffer, stream or socket.
      case 'logs':
        return (
          <LogViewer
            key={dialog.container.Id}
            container={dialog.container}
            instance={instance}
            onClose={close}
          />
        );
      case 'console':
        return (
          <ConsoleDialog
            key={dialog.container.Id}
            container={dialog.container}
            instance={instance}
            onClose={close}
          />
        );
      case 'container':
        return (
          <ConfirmDialog
            request={dialog.request}
            busy={busyIds.has(dialog.request.container.Id)}
            onCancel={close}
            onConfirm={(options) => runContainer(dialog.request, options, dialog)}
          />
        );
      case 'stack':
        return (
          <StackConfirmDialog
            stack={dialog.stack}
            action={dialog.action}
            busy={busyIds.has(stackKey(dialog.stack.Id))}
            onCancel={close}
            onConfirm={() => runStack(dialog.stack, dialog.action, dialog)}
          />
        );
      case 'editor': {
        const { target } = dialog;
        const existing = target.kind === 'existing' ? target.stack : undefined;
        const key = stackKey(existing?.Id ?? 'new');
        return (
          <StackEditor
            key={key}
            target={target}
            instance={instance}
            canDeploy={control?.allowPutControl === true}
            canPrune={control?.allowDestructive === true}
            busy={busyIds.has(key)}
            outcome={said}
            onDeploy={({ name, ...deployment }) =>
              void run({
                key,
                change: existing
                  ? { method: 'PUT', path: `/stacks/${existing.Id}`, body: deployment }
                  : { method: 'POST', path: '/stacks', body: { name, ...deployment } },
                done: () => `${existing?.Name ?? name}: ${existing ? 'deployed' : 'created'}`,
                from: dialog,
                // It holds the file the operator wrote: closing it would throw
                // away work an error message asked them to redo.
                stays: 'on failure',
              })
            }
            onClose={close}
          />
        );
      }
      case 'autoupdate': {
        const { stack } = dialog;
        const key = stackKey(stack.Id);
        return (
          <StackAutoUpdateDialog
            // The row from the latest read, so a webhook this dialog just
            // created is the one it shows rather than the absence it opened on.
            stack={normalizeStacks(payload).find((row) => row.Id === stack.Id) ?? stack}
            baseUrl={instances.find((entry) => entry.name === instance)?.baseUrl}
            busy={busyIds.has(key)}
            outcome={said}
            onCancel={close}
            onConfirm={(settings) =>
              void run({
                key,
                change: { method: 'PUT', path: `/stacks/${stack.Id}/autoupdate`, body: settings },
                done: () =>
                  settings.interval !== undefined || settings.webhook === true
                    ? `${stack.Name}: auto-update saved`
                    : `${stack.Name}: auto-update turned off`,
                from: dialog,
                // A success is worth reading here too: it is where a newly
                // created webhook URL first appears.
                stays: 'always',
              })
            }
          />
        );
      }
      case 'image': {
        const { image } = dialog;
        return (
          <ImageDeleteDialog
            image={image}
            users={imageUsers(usage, image.Id)}
            busy={busyIds.has(image.Id)}
            onCancel={close}
            onConfirm={() => {
              // By id rather than by tag: an id names exactly the layers on the
              // row that was pressed, where a tag is a pointer that another tag
              // may share. Docker refuses an id carrying several, which the
              // dialog says.
              void run({
                change: imageRequest('remove', image.Id),
                key: image.Id,
                done: () => `${image.RepoTags?.[0] ?? shortId(image.Id)}: deleted`,
                from: dialog,
                usage: true,
              });
            }}
          />
        );
      }
      case 'pull':
        return (
          <ImagePullDialog
            instance={instance}
            busy={busyIds.has(PULL)}
            outcome={said}
            onCancel={close}
            onConfirm={(request) =>
              void run({
                key: PULL,
                change: { method: 'POST', path: '/images/pull', body: request },
                done: (body) => {
                  const { status } = (body ?? {}) as { status?: unknown };
                  return `${request.reference}: ${typeof status === 'string' && status ? status : 'fetched'}`;
                },
                from: dialog,
                // A success names what Docker reported and the operator may want
                // another; a failure is worth reading beside the box that
                // produced it.
                stays: 'always',
                usage: true,
              })
            }
          />
        );
      case 'prune':
        return (
          <ImagePruneDialog
            reclaimable={reclaimableImageBytes(usage)}
            busy={busyIds.has(PRUNE)}
            onCancel={close}
            onConfirm={(options) => {
              void run({
                change: imageRequest('prune', options),
                key: PRUNE,
                done: pruned,
                from: dialog,
                usage: true,
              });
            }}
          />
        );
      default:
        return null;
    }
  };

  return (
    <div className="p-3">
      <div className="d-flex align-items-center justify-content-between mb-3">
        <h5 className="mb-0">Portainer</h5>
        <div className="d-flex align-items-center gap-3">
          {instances.length > 1 ? (
            <div className="d-flex align-items-center gap-2">
              <label className="form-label mb-0 small text-muted" htmlFor="portainer-instance">
                Instance
              </label>
              <select
                id="portainer-instance"
                className="form-select form-select-sm w-auto"
                value={instance ?? ''}
                onChange={(event) => selectInstance(event.target.value)}
              >
                {instances.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {/* What is being worked on, not a control: the choice itself is made
              by pressing a row on the Environments tab. Worth the space only
              where there is more than one, since a Portainer with one resolves
              it without being asked. */}
          {environments.length > 1 && chosen ? (
            <span className="small text-muted">
              Environment <span className="fw-semibold">{chosen.name}</span>
            </span>
          ) : null}
        </div>
      </div>

      {/* A real tablist, not a row of buttons that happen to look like one:
          the Bootstrap `active` class is a colour, and which tab is open is
          the single most important thing about the state of this panel. */}
      <ul className="nav nav-tabs mb-3" role="tablist">
        {visibleTabs.map((candidate) => (
          <li className="nav-item" key={candidate.id} role="presentation">
            <button
              type="button"
              role="tab"
              id={tabButtonId(candidate.id)}
              aria-selected={candidate.id === tab}
              aria-controls={TAB_PANEL_ID}
              // One tab stop for the whole strip, as a tablist has: Tab reaches
              // the tabs, the arrow keys move between them.
              tabIndex={candidate.id === tab ? 0 : -1}
              className={`nav-link ${candidate.id === tab ? 'active' : ''}`}
              onKeyDown={onTabKeyDown}
              onClick={() => setTab(candidate.id)}
            >
              {candidate.label}
            </button>
          </li>
        ))}
      </ul>

      {control?.self.warning ? (
        <div className="alert alert-warning py-2 small" role="alert">
          {control.self.warning}
        </div>
      ) : null}

      {error && error.message !== setupError?.message ? (
        // Not when the dismissible banner below already says the same thing:
        // a failing environment read reports itself twice, once through the
        // read the picker makes and once through the poll behind it.
        <Banner kind="danger">
          <Failure error={error} />
        </Banner>
      ) : null}

      {environmentWarning ? (
        <Banner kind="warning" onDismiss={() => setEnvironmentWarning(undefined)}>
          {environmentWarning}
        </Banner>
      ) : null}

      {/* Dismissed by hand rather than by the next poll: this one outlives a
          successful read, because a successful read is not an answer to it. */}
      {setupError ? (
        <Banner kind="danger" onDismiss={() => setSetupError(undefined)}>
          <Failure error={setupError} />
        </Banner>
      ) : null}

      {result && !said ? (
        <Banner
          kind={result.outcome.ok ? 'success' : 'danger'}
          onDismiss={() => setResult(undefined)}
        >
          <OutcomeNote outcome={result.outcome} />
        </Banner>
      ) : null}

      {/* The first-run state, not a failure: Portainer has several environments
          and the panel will not pick a Docker host on the operator's behalf.
          Restarting a container on the wrong one is the thing being avoided. */}
      {needsEnvironment ? (
        <div className="alert alert-info" role="alert">
          <div>Choose an environment to continue</div>
          <div className="small mt-1">
            This Portainer manages {environments.length} environments. Press the one this Signal K
            server should work with — it is remembered, so this is asked once.
          </div>
        </div>
      ) : null}

      {/* Announced, not just drawn: both of these are the panel's answer to a
          press, and a screen reader is told nothing by a bare div. */}
      {switching ? (
        <div className="text-muted" role="status">
          Switching environment…
        </div>
      ) : null}

      {loading && !switching && !error && !needsEnvironment ? (
        <div className="text-muted" role="status">
          Loading…
        </div>
      ) : null}

      {/* The Environments tab renders with no environment chosen — it is where
          the choice is made. Every other tab has nothing to show until then.
          It renders under a failed read too, and that is the point: a saved
          environment Portainer no longer has fails every read, and hiding the
          table hid the only row that could put it right. */}
      {!loading &&
      !switching &&
      (!error || tab === LANDING_TAB) &&
      (!needsEnvironment || tab === LANDING_TAB) ? (
        <div role="tabpanel" id={TAB_PANEL_ID} aria-labelledby={tabButtonId(tab)}>
          <TabBody
            tab={tab}
            payload={payload}
            environments={environments}
            environmentActions={{
              onSelect: (id) => void selectEnvironment(id),
              busy: switching,
            }}
            actions={{
              control,
              busyIds,
              onAction: requestAction,
              onLogs: (container) => setDialog({ kind: 'logs', container }),
              // Absent entirely, rather than disabled, on a server that cannot
              // serve a console at all: there is nothing an operator could do
              // about it, so a permanently dead button is only clutter.
              ...(control?.console.available
                ? { onConsole: (container) => setDialog({ kind: 'console', container }) }
                : {}),
            }}
            stackActions={{ control, busyIds, onAction: requestStackAction }}
            imageActions={{
              control,
              busyIds,
              onRemove: (image) => open({ kind: 'image', image }),
              usage,
            }}
            onPrune={() => open({ kind: 'prune' })}
            onPull={() => open({ kind: 'pull' })}
            onNewStack={() => open({ kind: 'editor', target: { kind: 'new' } })}
          />
        </div>
      ) : null}

      {drawDialog()}
    </div>
  );
}

/** What a prune did, in Docker's own figures rather than the panel's estimate. */
function pruned(body: unknown): string {
  const { deleted, reclaimed } = (body ?? {}) as { deleted?: unknown; reclaimed?: unknown };
  const count = typeof deleted === 'number' ? deleted : 0;
  if (count === 0) return 'Nothing to reclaim: no unused images were found';
  const freed = typeof reclaimed === 'number' ? formatBytes(reclaimed) : '—';
  return `${count} image${count === 1 ? '' : 's'} removed, ${freed} freed`;
}

function TabBody({
  tab,
  payload,
  environments,
  environmentActions,
  actions,
  stackActions,
  imageActions,
  onPrune,
  onPull,
  onNewStack,
}: {
  tab: TabId;
  payload: TabPayload;
  /** Held by the panel rather than taken from the payload, so switching
      environment does not blank the table the choice was made from. */
  environments: EnvironmentRow[];
  environmentActions: EnvironmentActionsProps;
  actions: ContainerActionsProps;
  stackActions: StackActionsProps;
  imageActions: ImageActionsProps;
  onPrune: () => void;
  onPull: () => void;
  onNewStack: () => void;
}): ReactElement {
  switch (tab) {
    case 'environments':
      return <EnvironmentsTable rows={environments} actions={environmentActions} />;
    case 'stacks':
      return (
        <div>
          <div className="d-flex justify-content-end mb-2">
            <GatedButton
              className="btn btn-sm btn-outline-primary"
              label="New stack"
              {...(stackActions.control?.allowPutControl ? {} : { reason: STACK_CONTROL_DISABLED })}
              onPress={onNewStack}
            />
          </div>
          {/* Normalized rather than trusted: these rows carry the ids that
              destructive actions are sent with. */}
          <StacksTable rows={normalizeStacks(payload)} actions={stackActions} />
        </div>
      );
    case 'images':
      return (
        <ImagesTab
          rows={rowsOf(payload.images)}
          actions={imageActions}
          onPrune={onPrune}
          onPull={onPull}
        />
      );
    case 'volumes':
      return <VolumesTable rows={rowsOf(payload.volumes)} />;
    case 'networks':
      return <NetworksTable rows={rowsOf(payload.networks)} />;
    case 'services':
      return <ServicesTable rows={rowsOf(payload.services)} />;
    case 'nodes':
      return <NodesTable rows={rowsOf(payload.nodes)} />;
    case 'containers':
    default:
      return <ContainersTable rows={rowsOf(payload.containers)} actions={actions} />;
  }
}

/**
 * The images, with what they cost above them.
 *
 * The summary is the reason this tab is worth a header at all: an operator
 * opens it because something is filling the disk, and the per-row sizes do not
 * add up to an answer — layers shared between images are counted in both. The
 * two figures beside the count come from Docker's own accounting, and are
 * absent rather than estimated when that read has not landed.
 */
function ImagesTab({
  rows,
  actions,
  onPrune,
  onPull,
}: {
  rows: DockerImage[];
  actions: ImageActionsProps;
  onPrune: () => void;
  onPull: () => void;
}): ReactElement {
  const total = actions.usage?.LayersSize;
  const reclaimable = reclaimableImageBytes(actions.usage);
  const gate = imageActionState(actions.control);
  // Fetching is gated on control alone, where deleting and pruning also need
  // destructive: a pull takes nothing away.
  const pull = imagePullState(actions.control);

  return (
    <div>
      <div className="d-flex justify-content-between align-items-center mb-2">
        <span className="small text-muted">
          {rows.length} image{rows.length === 1 ? '' : 's'}
          {typeof total === 'number' ? ` · ${formatBytes(total)} on disk` : ''}
          {reclaimable === undefined ? '' : ` · ${formatBytes(reclaimable)} reclaimable`}
        </span>
        <div className="d-flex gap-2">
          <GatedButton
            className="btn btn-sm btn-outline-primary"
            label="Fetch image"
            {...(pull.enabled ? {} : { reason: pull.reason })}
            onPress={onPull}
          />
          <GatedButton
            className="btn btn-sm btn-outline-danger"
            label={imageActionLabel('prune')}
            {...(gate.enabled ? {} : { reason: gate.reason })}
            onPress={onPrune}
          />
        </div>
      </div>
      <ImagesTable rows={rows} actions={actions} />
    </div>
  );
}

/**
 * A tab's rows, or none.
 *
 * `apiGet<TabPayload>` casts whatever came back; nothing checks it. A truthy
 * non-array — `{}` from a proxy, an error body from a future facade change —
 * skips the `?? []` and throws from `.map` during render. The panel is a guest
 * inside the Signal K admin UI, and a throw during render takes the host's
 * tree down with it, not just this panel.
 */
function rowsOf<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}
