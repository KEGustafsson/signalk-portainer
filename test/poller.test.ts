import type { MockAgent } from 'undici';
import { normalizeConfig } from '../src/config';
import type { MetaValue, PathValue } from '../src/deltas';
import { DeltaPoller } from '../src/poller';
import { InstanceRegistry } from '../src/registry';
import { Watchdog } from '../src/watchdog';
import * as fixtures from './fixtures';
import { createMockAgent, restoreGlobalDispatcher } from './support';

const config = normalizeConfig({
  instances: [
    { name: 'boat', host: 'boat.test', apiKey: 'ptr_boat' },
    { name: 'shore', host: 'shore.test', apiKey: 'ptr_shore' },
  ],
}).instances;

const boatOnly = normalizeConfig({
  instances: [{ name: 'boat', host: 'boat.test', apiKey: 'ptr_boat' }],
}).instances;

describe('DeltaPoller', () => {
  let agent: MockAgent;
  let published: { values: PathValue[]; meta: MetaValue[] }[];
  let logs: string[];

  beforeEach(() => {
    agent = createMockAgent();
    published = [];
    logs = [];
  });

  afterEach(async () => {
    await agent.close();
    restoreGlobalDispatcher();
  });

  const build = (registry: InstanceRegistry | undefined, level: 'health' | 'full' = 'full') =>
    new DeltaPoller({
      registry: () => registry,
      publish: (values, meta) => published.push({ values, meta }),
      log: (message) => logs.push(message),
      intervalMs: 60_000,
      pathPrefix: 'system.docker',
      level,
    });

  /** A reachable instance with one container. */
  const interceptOk = (origin: string) => {
    const pool = agent.get(origin);
    pool
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);
    pool
      .intercept({ path: '/api/endpoints/1/docker/containers/json?all=true', method: 'GET' })
      .reply(200, fixtures.containers);
    pool
      .intercept({ path: '/api/endpoints/1/docker/info', method: 'GET' })
      .reply(200, fixtures.standaloneInfo);
    pool.intercept({ path: '/api/system/status', method: 'GET' }).reply(200, fixtures.systemStatus);
    return pool;
  };

  const paths = (index = 0): Record<string, unknown> =>
    Object.fromEntries((published[index]?.values ?? []).map((entry) => [entry.path, entry.value]));

  describe('a body that is not what the type says', () => {
    /** A reachable instance whose container list is something else entirely. */
    const interceptContainers = (body: object) => {
      const pool = agent.get('https://boat.test:9443');
      pool
        .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
        .reply(200, [fixtures.localEnvironment]);
      pool
        .intercept({ path: '/api/endpoints/1/docker/containers/json?all=true', method: 'GET' })
        .reply(200, body);
      pool
        .intercept({ path: '/api/endpoints/1/docker/info', method: 'GET' })
        .reply(200, fixtures.standaloneInfo);
      pool
        .intercept({ path: '/api/system/status', method: 'GET' })
        .reply(200, fixtures.systemStatus);
    };

    it('does not reject when a container has no id', async () => {
      // `json<T>()` casts the body without checking it, so nothing upstream
      // guarantees this shape. An unhandled rejection here ends the whole
      // Signal K process, not just the poll.
      interceptContainers([{ Names: ['/nameless'], State: 'running', Status: 'Up' }]);

      await expect(build(new InstanceRegistry(boatOnly)).poll()).resolves.toBeUndefined();
    });

    it('does not reject when the body is not a list at all', async () => {
      interceptContainers({ message: 'unauthorized' });

      await expect(build(new InstanceRegistry(boatOnly)).poll()).resolves.toBeUndefined();
    });

    it('still publishes the containers that can be keyed', async () => {
      interceptContainers([
        { Names: ['/nameless'], State: 'running', Status: 'Up' },
        { Id: 'abc123def456', Names: ['/good'], State: 'running', Status: 'Up 1 hour' },
      ]);

      await build(new InstanceRegistry(boatOnly)).poll();

      expect(paths()['system.docker.boat.containers.good.state']).toBe('running');
    });

    it('survives a publish that throws, rather than taking the server down', async () => {
      // `publish` ends in `app.handleMessage`. A throw from Signal K itself
      // must not become an unhandled rejection either.
      interceptOk('https://boat.test:9443');
      const poller = new DeltaPoller({
        registry: () => new InstanceRegistry(boatOnly),
        publish: () => {
          throw new Error('handleMessage exploded');
        },
        log: (message) => logs.push(message),
        intervalMs: 60_000,
        pathPrefix: 'system.docker',
        level: 'full',
      });

      await expect(poller.poll()).resolves.toBeUndefined();
      expect(logs.join('\n')).toContain('handleMessage exploded');
    });
  });

  it('reports reachability on every poll, not just at startup', async () => {
    // Without this the plugin status is a snapshot of start(): a Portainer
    // that comes up a minute later reads as unreachable forever, and one that
    // dies overnight still reads as connected in the morning.
    interceptOk('https://boat.test:9443');
    const health: { name: string; reachable: boolean }[][] = [];
    const poller = new DeltaPoller({
      registry: () => new InstanceRegistry(boatOnly),
      publish: (values, meta) => published.push({ values, meta }),
      log: (message) => logs.push(message),
      intervalMs: 60_000,
      pathPrefix: 'system.docker',
      level: 'full',
      onHealth: (instances) => health.push(instances),
    });

    await poller.poll();

    expect(health).toHaveLength(1);
    expect(health[0]).toEqual([{ name: 'boat', reachable: true }]);
  });

  it('reports an instance that has gone away, with the reason', async () => {
    const health: { name: string; reachable: boolean; error?: string }[][] = [];
    const poller = new DeltaPoller({
      registry: () => new InstanceRegistry(boatOnly),
      publish: (values, meta) => published.push({ values, meta }),
      log: (message) => logs.push(message),
      intervalMs: 60_000,
      pathPrefix: 'system.docker',
      level: 'full',
      onHealth: (instances) => health.push(instances),
    });

    await poller.poll();

    expect(health[0]?.[0]?.reachable).toBe(false);
    expect(health[0]?.[0]?.error).toBeTruthy();
  });

  describe('reading one instance because Docker said it changed', () => {
    it('publishes that instance without touching the others', async () => {
      // What the event stream asks for: the container that just died shows up
      // now rather than at the end of the interval, and the instance beside it
      // is not re-read for nothing.
      interceptOk('https://boat.test:9443');

      await build(new InstanceRegistry(config)).refresh('boat');

      expect(published).toHaveLength(1);
      expect(paths(0)['system.docker.boat.status.reachable']).toBe(true);
      expect(agent.pendingInterceptors()).toHaveLength(0);
    });

    it('asks Docker rather than the list the panel read a moment ago', async () => {
      // The panel polls the same list under the same cache key. Answered from
      // it, the event that a container died republished it as running, and the
      // alarm waited out the interval the event was there to beat.
      interceptOk('https://boat.test:9443');
      const registry = new InstanceRegistry(config);
      await registry.get('boat').docker.listContainers(true);
      agent
        .get('https://boat.test:9443')
        .intercept({ path: '/api/endpoints/1/docker/containers/json?all=true', method: 'GET' })
        .reply(200, [{ ...fixtures.containers[0]!, State: 'exited' }]);

      await build(registry).refresh('boat');

      const states = Object.entries(paths(0)).filter(([path]) => path.endsWith('.state'));
      expect(states).toEqual([[expect.any(String), 'exited']]);
    });

    it('ignores an instance that is not configured', async () => {
      await build(new InstanceRegistry(boatOnly)).refresh('shore');

      expect(published).toEqual([]);
    });

    it('publishes nothing once the poller has stopped', async () => {
      const poller = build(new InstanceRegistry(boatOnly));
      poller.stop();

      await poller.refresh('boat');

      expect(published).toEqual([]);
    });

    it('reads the same instance one at a time, and does not lose the second ask', async () => {
      // Two reads of the same container list at once is exactly the bandwidth
      // this exists to save — but an event that arrived while a read was
      // running described a Docker that read may not have seen, so it is not
      // dropped either. One trailing read covers it; a burst of them is
      // already coalesced before it gets here.
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      let concurrent = 0;
      let overlapped = false;
      const registry = {
        names: ['boat'],
        get: () => ({
          capabilities: () => Promise.resolve({ swarm: false }),
          docker: {
            listContainers: async () => {
              reads += 1;
              concurrent += 1;
              if (concurrent > 1) overlapped = true;
              if (reads === 1) await held;
              concurrent -= 1;
              return fixtures.containers;
            },
          },
        }),
      } as unknown as InstanceRegistry;

      const poller = build(registry);
      const first = poller.refresh('boat');
      const second = poller.refresh('boat');
      release();
      await Promise.all([first, second]);

      expect(overlapped).toBe(false);
      expect(reads).toBe(2);
    });

    it('drops a slow interval read that lands after a newer one published', async () => {
      // The race the event stream introduces: an interval read of an instance
      // is still in flight when an event arrives, the event-driven read
      // finishes first with the newer truth, and the interval read then lands
      // with the older one. Published, it would put the container back the way
      // it was until something read again.
      let releaseSlow!: () => void;
      const slow = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let reads = 0;
      const registry = {
        names: ['boat'],
        get: () => ({
          capabilities: () => Promise.resolve({ swarm: false }),
          docker: {
            listContainers: async () => {
              reads += 1;
              if (reads === 1) {
                await slow;
                // The stale answer: the container is still running.
                return fixtures.containers;
              }
              return [];
            },
          },
        }),
      } as unknown as InstanceRegistry;

      const poller = build(registry);
      const interval = poller.poll();
      await poller.refresh('boat');
      releaseSlow();
      await interval;

      // Two reads happened, but only the newer one reached the deltas.
      expect(reads).toBe(2);
      expect(published).toHaveLength(1);
      expect(paths(0)['system.docker.boat.containers.ais_logger.state']).toBeUndefined();
    });
  });

  it('counts a poll for the watchdog even when an event overtook it', async () => {
    // Dropped along with its picture, a container whose events kept overtaking
    // the polls stayed in its grace for good, and never raised the alarm.
    const waiting = [{ ...fixtures.containers[1]!, State: 'created', Status: 'Created' }];
    let hold: Promise<void> | undefined;
    const registry = {
      names: ['boat'],
      get: () => ({
        capabilities: () => Promise.resolve({ swarm: false }),
        docker: {
          listContainers: async () => {
            const held = hold;
            hold = undefined;
            await held;
            return waiting;
          },
        },
      }),
    } as unknown as InstanceRegistry;
    const raised: string[] = [];
    const poller = new DeltaPoller({
      registry: () => registry,
      publish: () => undefined,
      log: (message) => logs.push(message),
      intervalMs: 60_000,
      pathPrefix: 'system.docker',
      level: 'health',
      watchdog: new Watchdog('system.docker', [{ instance: 'boat', container: 'ais-logger' }]),
      publishNotifications: (sent) =>
        raised.push(...sent.filter((entry) => entry.value.state === 'alarm').map((e) => e.path)),
    });

    for (let interval = 0; interval < 2; interval += 1) {
      expect(raised).toEqual([]);
      let release!: () => void;
      hold = new Promise<void>((resolve) => (release = resolve));
      const poll = poller.poll();
      await poller.refresh('boat');
      release();
      await poll;
    }

    expect(raised).toHaveLength(1);
  });

  it('publishes each instance as its own snapshot settles', async () => {
    interceptOk('https://boat.test:9443');
    interceptOk('https://shore.test:9443');

    await build(new InstanceRegistry(config)).poll();

    // One message per instance: waiting to send them together is what let a
    // slow instance hold a fast one's data.
    expect(published).toHaveLength(2);
    const values = Object.assign(paths(0), paths(1));
    expect(values['system.docker.boat.status.reachable']).toBe(true);
    expect(values['system.docker.shore.status.reachable']).toBe(true);
  });

  it('does not hold one instance behind the timeout of another', async () => {
    // A shore Portainer may sit at the 120s timeout ceiling on a marina link.
    // Publishing only once every snapshot had settled meant the boat's own
    // containers — and the watchdog alarm that follows them — arrived two
    // minutes late on a 30s interval, which is the failure the watchdog exists
    // to prevent.
    let answerShore!: () => void;
    const shoreAnswered = new Promise<void>((resolve) => {
      answerShore = resolve;
    });
    const registry = {
      names: ['boat', 'shore'],
      get: (name: string) => ({
        capabilities: () => Promise.resolve({ swarm: false }),
        docker: {
          listContainers: async () => {
            if (name === 'shore') await shoreAnswered;
            return fixtures.containers;
          },
        },
      }),
    } as unknown as InstanceRegistry;

    const poller = build(registry);
    const polled = poller.poll();
    await new Promise((resolve) => setImmediate(resolve));

    // The boat has published while the shore request is still in flight.
    expect(paths(0)['system.docker.boat.status.reachable']).toBe(true);
    expect(published).toHaveLength(1);

    answerShore();
    await polled;
    expect(paths(1)['system.docker.shore.status.reachable']).toBe(true);
  });

  it('reports the health of every instance together, once the poll has settled', async () => {
    // "1/2 reachable" cannot be assembled one instance at a time, so this stays
    // a statement about the poll as a whole.
    interceptOk('https://boat.test:9443');
    agent
      .get('https://shore.test:9443')
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(503, { message: 'down' });
    const health: { name: string; reachable: boolean }[][] = [];
    const poller = new DeltaPoller({
      registry: () => new InstanceRegistry(config),
      publish: (values, meta) => published.push({ values, meta }),
      log: (message) => logs.push(message),
      intervalMs: 60_000,
      pathPrefix: 'system.docker',
      level: 'full',
      onHealth: (instances) => health.push(instances),
    });

    await poller.poll();

    expect(health).toHaveLength(1);
    expect(health[0]?.map((entry) => [entry.name, entry.reachable])).toEqual([
      ['boat', true],
      ['shore', false],
    ]);
  });

  it('still reports health when one instance cannot be published at all', async () => {
    // The publish is per instance now, so one instance's failure must not take
    // the status line — the only thing that says a Portainer is down — with it.
    interceptOk('https://boat.test:9443');
    const health: { name: string; reachable: boolean }[][] = [];
    const poller = new DeltaPoller({
      registry: () => new InstanceRegistry(boatOnly),
      publish: () => {
        throw new Error('handleMessage exploded');
      },
      log: (message) => logs.push(message),
      intervalMs: 60_000,
      pathPrefix: 'system.docker',
      level: 'full',
      onHealth: (instances) => health.push(instances),
    });

    await poller.poll();

    expect(health[0]).toEqual([{ name: 'boat', reachable: true }]);
    expect(logs.join('\n')).toContain('publishing instance boat failed');
  });

  it('publishes values and metadata together', async () => {
    interceptOk('https://boat.test:9443');

    await build(new InstanceRegistry(boatOnly)).poll();

    // A numeric path arriving before its units renders unlabelled for a poll.
    expect(published[0]?.meta.length).toBeGreaterThan(0);
    expect(published[0]?.values.length).toBeGreaterThan(0);
  });

  it('reports an unreachable instance as data rather than throwing', async () => {
    agent
      .get('https://boat.test:9443')
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(500, { message: 'boom' });

    await expect(build(new InstanceRegistry(boatOnly)).poll()).resolves.toBeUndefined();

    expect(paths()['system.docker.boat.status.reachable']).toBe(false);
    expect(logs.join('\n')).toContain('poll of instance boat failed');
  });

  it('keeps polling the reachable instance when another is down', async () => {
    interceptOk('https://boat.test:9443');
    agent
      .get('https://shore.test:9443')
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(503, { message: 'down' });

    await build(new InstanceRegistry(config)).poll();

    const values = Object.assign(paths(0), paths(1));
    expect(values['system.docker.boat.status.reachable']).toBe(true);
    expect(values['system.docker.shore.status.reachable']).toBe(false);
    expect(values['system.docker.boat.status.containersTotal']).toBe(fixtures.containers.length);
  });

  it('publishes nothing at all without a registry', async () => {
    await build(undefined).poll();
    expect(published).toHaveLength(0);
  });

  it('does not start a second poll while one is in flight', async () => {
    // One set of interceptors: a second concurrent poll would find none and the
    // instance would be reported unreachable.
    interceptOk('https://boat.test:9443');

    const poller = build(new InstanceRegistry(boatOnly));
    await Promise.all([poller.poll(), poller.poll()]);

    expect(published).toHaveLength(1);
    expect(paths()['system.docker.boat.status.reachable']).toBe(true);
  });

  it('carries the configured level through to what it publishes', async () => {
    interceptOk('https://boat.test:9443');

    await build(new InstanceRegistry(boatOnly), 'health').poll();

    const published_ = Object.keys(paths());
    expect(published_.some((path) => path.endsWith('.state'))).toBe(true);
    expect(published_.some((path) => path.endsWith('.image'))).toBe(false);
  });

  it('clears what it published when it stops', async () => {
    interceptOk('https://boat.test:9443');
    const poller = build(new InstanceRegistry(boatOnly));
    await poller.poll();

    poller.stop();

    const cleared = Object.fromEntries(
      (published[1]?.values ?? []).map((entry) => [entry.path, entry.value]),
    );
    expect(cleared['system.docker.boat.status.reachable']).toBeNull();
    expect(Object.values(cleared).every((value) => value === null)).toBe(true);
  });

  it('publishes nothing after stopping', async () => {
    interceptOk('https://boat.test:9443');
    const poller = build(new InstanceRegistry(boatOnly));

    poller.stop();
    published = [];
    await poller.poll();

    // The interceptors go unconsumed because no poll ran; agent.close() in
    // afterEach tolerates that, and the point here is the silence.
    expect(published).toHaveLength(0);
  });
});
