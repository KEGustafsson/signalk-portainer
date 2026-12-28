import type { IRouter } from 'express';
import {
  ConfigError,
  normalizeConfig,
  PLUGIN_SCHEMA,
  PLUGIN_UI_SCHEMA,
  type PluginConfig,
  type RawConfig,
} from './config';
import type { MetaValue, PathValue } from './deltas';
import { ExecTickets } from './exectickets';
import { openConsole, type ConsoleServer } from './console';
import { ConsoleSessions } from './consolesessions';
import { registerRoutes, type FacadeHandle } from './facade';
import { messageOf } from './errors';
import { ContainerEvents } from './events';
import { DeltaPoller, type InstanceHealth, type KeyedContainer } from './poller';
import { PutHandlers, replaceKnownContainers } from './put';
import { InstanceRegistry } from './registry';
import { redactText } from './redact';
import { detectSelfContainer, type SelfContainer } from './self';
import type { SignalKApp, SignalKPlugin } from './signalk';
import { Watchdog, type Notification } from './watchdog';

const PLUGIN_ID = 'signalk-portainer';

const plugin = (app: SignalKApp): SignalKPlugin => {
  let registry: InstanceRegistry | undefined;
  let config: PluginConfig | undefined;
  /**
   * The options as the server handed them over, untouched. `savePluginOptions`
   * takes the schema's own shape rather than the normalized config, and
   * writing back a normalized object would rewrite every field the operator
   * set — a saved environment id must not quietly rewrite their host or port.
   */
  let rawOptions: RawConfig | undefined;
  let poller: DeltaPoller | undefined;
  let events: ContainerEvents | undefined;
  /** Containers seen on the last poll, keyed by "<instance>/<key>", for PUT. */
  let seen = new Map<string, KeyedContainer>();
  // The router is registered once, for the life of the server. This is how a
  // stop() reaches what it left running.
  let facade: FacadeHandle | undefined;
  /**
   * Console authorisations, and the socket endpoint that redeems them. Both
   * absent when the server is too old to let a plugin serve a WebSocket, and
   * the console is then not offered rather than half-offered.
   */
  let tickets: ExecTickets | undefined;
  let sessions: ConsoleSessions | undefined;
  let consoleServer: ConsoleServer | undefined;
  // Detected once at load: the container id cannot change under a running
  // process, and probing /proc on every request would be wasted work.
  const self: SelfContainer = detectSelfContainer();

  const log = (message: string): void => app.debug(redactText(message));

  /**
   * One delta carrying this poll's values and any first-time metadata.
   *
   * Both go in a single message so a dashboard never renders a numeric path for
   * a moment before learning its units.
   */
  const publish = (values: PathValue[], meta: MetaValue[]): void => {
    const updates: Record<string, unknown>[] = [];
    if (values.length > 0) updates.push({ values });
    if (meta.length > 0) updates.push({ meta });
    if (updates.length === 0) return;
    app.handleMessage(PLUGIN_ID, {
      updates,
    } as Parameters<typeof app.handleMessage>[1]);
  };

  /**
   * Notifications go out as ordinary deltas on notifications.* paths, which is
   * how every other Signal K alarm reaches a chartplotter.
   */
  const publishNotifications = (notifications: Notification[]): void => {
    if (notifications.length === 0) return;
    publish(
      notifications.map((entry) => ({ path: entry.path, value: entry.value })),
      [],
    );
  };

  /**
   * Instances that were configured but could not be used.
   *
   * Carried into every status line rather than reported once. An instance that
   * failed validation is dropped so the working ones still start, and the only
   * thing left that can say a Portainer is missing is the status the operator
   * reads — a single line at start() would be overwritten by the first health
   * report a second later.
   */
  let configProblems: string[] = [];
  const withProblems = (message: string): string =>
    configProblems.length === 0 ? message : `${message} — ${configProblems.join('; ')}`;

  // Redaction happens once, here, so no host callback can ever receive a raw
  // message: setPluginStatus/setPluginError persist their text in the server.
  //
  // Nor twice: a probe that goes on failing is asked again on every poll, and an
  // operator learns to ignore a channel that repeats itself.
  let said: string | undefined;
  const say = (message: string, publish: (safe: string) => void): void => {
    const safe = redactText(withProblems(message));
    if (safe === said) return;
    said = safe;
    publish(safe);
  };
  const setStatus = (message: string): void =>
    say(message, (safe) => {
      app.setPluginStatus(safe);
      app.debug(safe);
    });
  const setError = (message: string): void =>
    say(message, (safe) => {
      app.setPluginError(safe);
      app.error(safe);
    });

  /**
   * The status line, kept current by the poller.
   *
   * `reportHealth` below runs once, at start(). On its own that makes the
   * status a snapshot of the plugin's first two seconds: a Portainer that
   * comes up a minute later reads as unreachable forever, and one that dies
   * overnight still reads as connected in the morning. The poller already
   * learns this every interval, so it says so.
   *
   * Only on a change, though. An unreachable instance re-reported every 30
   * seconds would fill the server log with the same line, and an operator
   * learns to ignore a channel that repeats itself.
   */
  // Cleared by both start() and stop(): a summary left over from the last run
  // makes the "only on a change" check above swallow the first poll that
  // agrees with it, so an error status raised while Portainer was briefly down
  // would stand for as long as the plugin runs.
  let lastHealth: string | undefined;
  const reportPolledHealth = (instances: InstanceHealth[]): void => {
    const down = instances.filter((instance) => !instance.reachable);
    const summary = down.length === 0 ? 'up' : down.map((i) => `${i.name}:${i.error}`).join(';');
    if (summary === lastHealth) return;
    lastHealth = summary;

    if (down.length === 0) {
      // Back to a full description, which needs versions the poll does not
      // carry; the probe is cheap and only runs on a change.
      void reportHealth();
      return;
    }
    const detail = down.map((i) => `${i.name}: ${i.error ?? 'unreachable'}`).join('; ');
    if (down.length === instances.length) setError(`No Portainer instance reachable — ${detail}`);
    else setError(`${instances.length - down.length}/${instances.length} reachable — ${detail}`);
  };

  /**
   * Reports reachability without blocking start(): the plugin must come up
   * even when Portainer is down, so the UI can say why.
   */
  const reportHealth = async (): Promise<void> => {
    // stop() can clear the registry, and a restart can replace it, while this
    // probe is in flight; results from a superseded registry must be dropped.
    const active = registry;
    if (!active) return;
    try {
      const health = await active.health();
      if (registry !== active) return;
      const up = health.filter((instance) => instance.reachable);
      if (up.length === health.length) {
        const detail = up
          .map((instance) => {
            const version = instance.portainerVersion ? ` ${instance.portainerVersion}` : '';
            const swarm = instance.capabilities?.swarm ? ', swarm' : '';
            return `${instance.name}${version} (${instance.environment?.name ?? '?'}${swarm})`;
          })
          .join('; ');
        setStatus(`Connected: ${detail}`);
        return;
      }
      // The poll and this probe can disagree: a list was read, `docker/info` was
      // not. Forgetting what the poll last said has the next one speak again,
      // or this error would outlive its cause until the next real outage.
      lastHealth = undefined;
      const failed = health.filter((instance) => !instance.reachable);
      const detail = failed.map((i) => `${i.name}: ${i.error ?? 'unreachable'}`).join('; ');
      if (up.length === 0) setError(`No Portainer instance reachable — ${detail}`);
      else setError(`${up.length}/${health.length} instances reachable — ${detail}`);
    } catch (cause) {
      if (registry !== active) return;
      setError(`Health check failed: ${messageOf(cause)}`);
    }
  };

  /**
   * Writes the panel's environment choice back into the plugin options, so it
   * is still there after a restart and the operator never has to find the id
   * themselves. Only that one field is touched.
   */
  const saveEnvironment = async (instance: string, environmentId: number): Promise<void> => {
    // Before anything that can fail: the choice is live whether or not it can be
    // saved, and what watches the instance has to follow it now, not when its
    // old event stream happens to drop.
    events?.restart(instance);
    void poller?.refresh(instance);
    if (typeof app.savePluginOptions !== 'function') {
      throw new Error('this Signal K server cannot save plugin options');
    }
    const raw = rawOptions;
    // The row the running instance was built from: normalization trims its name
    // and skips disabled rows, so the first one spelled this way may be parked.
    const entry = raw?.instances?.find(
      (candidate) => candidate?.enabled !== false && candidate?.name?.trim() === instance,
    );
    if (!entry) {
      throw new Error(`no configured instance named "${instance}" to save against`);
    }

    entry.environmentId = environmentId;
    // A name left over from an earlier configuration would be ignored anyway —
    // the id wins — but leaving it there makes the saved options read as if
    // two different environments were chosen.
    entry.environmentName = '';
    if (config) {
      const live = config.instances.find((candidate) => candidate.name === instance);
      if (live) live.environment = { id: environmentId, name: '' };
    }

    await new Promise<void>((resolve, reject) => {
      app.savePluginOptions!(raw as object, (cause) => {
        if (cause) reject(cause);
        else resolve();
      });
    });
    log(`environment for instance "${instance}" saved as ${environmentId}`);
  };

  /**
   * Undoes everything start() may have set running.
   *
   * Shared with start()'s own failure path, which used to clear the variables
   * without closing the registry — orphaning an undici Agent per TLS-configured
   * instance — and left the console endpoint, its tickets and its sessions
   * live whenever something after openConsole() threw, one more registered
   * WebSocket endpoint per enable/disable cycle.
   */
  const shutdown = (): void => {
    // Before the poller, and before the registry closes: an open event stream
    // holds a client from the registry, and a subscription that outlived the
    // poller would ask a stopped one to read.
    events?.stop();
    events = undefined;
    // Before the registry closes: stopping clears the published paths, and
    // that clearing delta has to go out while the plugin still can send it.
    poller?.stop();
    poller = undefined;
    seen = new Map();
    // Every open shell ends with the plugin, and every unredeemed ticket
    // stops being one.
    // Before the registry closes: an open stream holds a client from it.
    facade?.shutdown();
    consoleServer?.close();
    consoleServer = undefined;
    tickets?.clear();
    tickets = undefined;
    sessions?.clear();
    sessions = undefined;
    registry?.close();
    registry = undefined;
    config = undefined;
    lastHealth = undefined;
  };

  return {
    id: PLUGIN_ID,
    name: 'Portainer',
    description: 'Manage Portainer CE containers and stacks, and publish container health',
    schema: PLUGIN_SCHEMA,
    // Hides the environment fields the panel writes for itself, and puts the
    // rest in the order an operator fills them in.
    uiSchema: PLUGIN_UI_SCHEMA,

    start(options: object, _restart: (newConfiguration: object) => void): void {
      // A start on top of a start ends the first: the server stops a plugin
      // before restarting it, but nothing here should depend on that, and a
      // second start without a stop used to leave the first poller polling,
      // its clients open and a second console endpoint registered.
      if (registry || poller || events || consoleServer) shutdown();
      try {
        // A status from the previous run says nothing about this one, and a
        // stale summary here is what makes the first healthy poll report
        // nothing at all.
        lastHealth = undefined;
        said = undefined;
        configProblems = [];
        rawOptions = options;
        config = normalizeConfig(options);
        // Reported through every status line from here on: an instance that
        // was dropped is invisible otherwise, and the operator's second
        // Portainer would simply never appear.
        configProblems = config.problems;
        registry = new InstanceRegistry(config.instances, log);
        if (self.inContainer && !self.identified) {
          log(
            'Running in a container but unable to identify which one — the Signal K container cannot be protected from being stopped',
          );
        } else if (self.identified) {
          log(`Signal K appears to run in container ${self.shortId} (via ${self.source})`);
        }
        setStatus(`Starting — ${registry.names.length} instance(s): ${registry.names.join(', ')}`);
        void reportHealth();

        // Feature-detected rather than assumed: a plugin WebSocket needs a
        // server new enough to offer one, and on an older one the console is
        // absent from /control instead of being a button that cannot work.
        if (config.control.allowPutControl && typeof app.registerWebSocket === 'function') {
          tickets = new ExecTickets();
          sessions = new ConsoleSessions();
          consoleServer = openConsole({
            register: (path) => app.registerWebSocket!(path),
            tickets,
            sessions,
            registry: () => registry,
            log,
          });
        } else if (config.control.allowPutControl) {
          log(
            'This Signal K server cannot serve a plugin WebSocket, so the container console is not available',
          );
        }

        // Only when something is actually watched. Alarms nobody asked for are
        // worse than no alarms: the first thing an operator does with an alarm
        // they did not configure is learn to ignore that channel.
        const watchdog =
          config.control.watchdog.length > 0
            ? new Watchdog(config.telemetry.pathPrefix, config.control.watchdog)
            : undefined;

        // Deliberately not coupled to the telemetry level. PUT paths are
        // discovered from the poll, and the poll runs whenever there is a
        // watchdog or anything to publish — but turning deltas off to save
        // bandwidth should not silently remove PUT control, which is what a
        // `level !== 'off'` condition here used to do, with nothing saying so.
        const putsWanted = config.control.allowPutControl;
        const puts =
          putsWanted && app.registerPutHandler
            ? new PutHandlers(
                {
                  registry: () => registry,
                  config: () => config,
                  self: () => self,
                  log,
                  register: (context, path, handler) =>
                    app.registerPutHandler?.(context, path, handler),
                },
                (instance, key) => seen.get(`${instance}/${key}`),
              )
            : undefined;

        // 'off' means off: no polling, no paths. The one thing that still needs
        // a poll is a configured watchdog, which cannot check a container
        // without looking at it — it then publishes alarms and nothing else.
        // `putsWanted` belongs here: PUT paths are discovered by the poll's
        // onKeys callback, so decoupling PUT from the telemetry level (which
        // this change did) without this leaves allowPutControl on and no path
        // ever registered — control that says it is enabled and does nothing.
        if (config.telemetry.level !== 'off' || watchdog || putsWanted) {
          const prefix = config.telemetry.pathPrefix;
          poller = new DeltaPoller({
            registry: () => registry,
            // A level of 'off' still polls for the watchdog, so the values are
            // built and then dropped rather than sent.
            publish: config.telemetry.level === 'off' ? () => undefined : publish,
            log,
            intervalMs: config.telemetry.intervalSeconds * 1000,
            pathPrefix: prefix,
            level: config.telemetry.level === 'off' ? 'health' : config.telemetry.level,
            watchdog,
            publishNotifications,
            onKeys: (instance, containers) => {
              // Replaced, not merged: a container that has gone must stop
              // resolving, or a PUT to its path reaches Docker and fails as a
              // gateway error instead of saying plainly that it is not there.
              seen = replaceKnownContainers(seen, instance, containers);
              puts?.register(
                instance,
                containers.map((container) => container.key),
                prefix,
              );
            },
            onHealth: reportPolledHealth,
          });
          poller.start();

          // Docker's own account of what changed, where it can be had. The
          // interval above still runs: this only brings the read forward from
          // "within the interval" to "as it happens", and an instance whose
          // events cannot be streamed simply keeps the interval it had.
          const started = poller;
          events = new ContainerEvents({
            registry: () => registry,
            onChange: (instance) => void started.refresh(instance),
            log,
          });
          events.start();
        }
      } catch (cause) {
        // Symmetric with stop(): a half-started plugin holds the same things a
        // running one does.
        shutdown();
        if (cause instanceof ConfigError) setError(cause.message);
        else setError(`Failed to start: ${messageOf(cause)}`);
      }
    },

    stop(): void {
      shutdown();
      setStatus('Stopped');
    },

    registerWithRouter(router: IRouter): void {
      facade = registerRoutes(router, {
        registry: () => registry,
        config: () => config,
        self: () => self,
        log,
        saveEnvironment,
        // Read through a getter rather than captured: the router is registered
        // once, and the tickets come and go with each start.
        get execTickets() {
          return tickets;
        },
        get consoleSessions() {
          return sessions;
        },
      });
    },
  };
};

export = plugin;
