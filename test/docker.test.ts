import type { MockAgent } from 'undici';
import { logQuery, DEFAULT_LOG_TAIL, MAX_LOG_TAIL } from '../src/client';
import { PortainerError } from '../src/errors';
import * as fixtures from './fixtures';
import {
  BASE_URL,
  createClient,
  createMockAgent,
  expectAllConsumed,
  expectNotRequested,
  restoreGlobalDispatcher,
} from './support';

describe('PortainerClient docker read surface', () => {
  let agent: MockAgent;

  beforeEach(() => {
    agent = createMockAgent();
  });

  afterEach(async () => {
    await agent.close();
    restoreGlobalDispatcher();
  });

  /** Every docker call resolves the environment first. */
  const withEnvironment = () =>
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);

  it('lists running containers by default and all containers on request', async () => {
    withEnvironment();
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints/1/docker/containers/json', method: 'GET' })
      .reply(200, [fixtures.containers[0]]);
    pool
      .intercept({ path: '/api/endpoints/1/docker/containers/json?all=true', method: 'GET' })
      .reply(200, fixtures.containers);

    const client = createClient(agent);

    await expect(client.docker.listContainers()).resolves.toHaveLength(1);
    await expect(client.docker.listContainers(true)).resolves.toHaveLength(2);
  });

  it('caches the container list but not an inspect', async () => {
    withEnvironment();
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints/1/docker/containers/json', method: 'GET' })
      .reply(200, fixtures.containers);
    pool
      .intercept({ path: '/api/endpoints/1/docker/containers/c1f0e2a3b4c5/json', method: 'GET' })
      .reply(200, fixtures.containerInspect)
      .times(2);

    const client = createClient(agent);

    await client.docker.listContainers();
    await client.docker.listContainers();
    await client.docker.inspectContainer('c1f0e2a3b4c5');
    await client.docker.inspectContainer('c1f0e2a3b4c5');

    // One list interceptor consumed by two calls; two inspects consumed by two.
    expectAllConsumed(agent);
  });

  it('drops the container list after a mutation but keeps the environment', async () => {
    // Registered once: a second /api/endpoints request has no interceptor and
    // fails the test, which is the point — a mutation must not cost one.
    withEnvironment();
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints/1/docker/containers/json', method: 'GET' })
      .reply(200, fixtures.containers)
      .times(2);
    pool
      .intercept({ path: '/api/endpoints/1/docker/containers/c1f0e2a3b4c5/stop', method: 'POST' })
      .reply(204, '');

    const client = createClient(agent);

    await client.docker.listContainers();
    await client.docker.stopContainer('c1f0e2a3b4c5');
    // Served from Portainer again rather than from the pre-stop snapshot.
    await client.docker.listContainers();

    expectAllConsumed(agent);
  });

  it('waits out the grace period it asked Docker for', async () => {
    // Docker holds the request open for the whole grace period before it
    // SIGKILLs, so a 30s stop bounded by the 10s read budget aborts a call
    // that was going to succeed — and Docker stops the container anyway,
    // leaving the operator with an error and a stopped container.
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints/1/docker/containers/abc/stop?t=30', method: 'POST' })
      .reply(204, '')
      .delay(150);

    const client = createClient(agent, { timeoutMs: 50 });

    await expect(client.docker.stopContainer('abc', 30)).resolves.toBeUndefined();
  });

  it('holds a call that asked for no grace period to the read budget', async () => {
    // The budget is widened for the wait the caller asked for, not for
    // everything: a start that hangs must still give up.
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints/1/docker/containers/abc/start', method: 'POST' })
      .reply(204, '')
      .delay(150);

    const client = createClient(agent, { timeoutMs: 50 });

    await expect(client.docker.startContainer('abc')).rejects.toBeInstanceOf(PortainerError);
  });

  it('encodes the container id into the inspect path', async () => {
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints/1/docker/containers/odd%2Fname/json', method: 'GET' })
      .reply(200, fixtures.containerInspect);

    const client = createClient(agent);
    await expect(client.docker.inspectContainer('odd/name')).resolves.toBeTruthy();
  });

  it('turns Docker’s null volume list into an empty array', async () => {
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints/1/docker/volumes', method: 'GET' })
      .reply(200, fixtures.emptyVolumeList);

    const client = createClient(agent);
    await expect(client.docker.listVolumes()).resolves.toEqual([]);
  });

  it('unwraps the volume list envelope', async () => {
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints/1/docker/volumes', method: 'GET' })
      .reply(200, fixtures.volumeList);

    const client = createClient(agent);
    const volumes = await client.docker.listVolumes();
    expect(volumes.map((v) => v.Name)).toEqual(['influxdb-data']);
  });

  it('reads images, networks and disk usage through the proxy', async () => {
    withEnvironment();
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints/1/docker/images/json', method: 'GET' })
      .reply(200, fixtures.images);
    pool
      .intercept({ path: '/api/endpoints/1/docker/networks', method: 'GET' })
      .reply(200, fixtures.networks);
    pool
      .intercept({ path: '/api/endpoints/1/docker/system/df', method: 'GET' })
      .reply(200, { LayersSize: 1234 });

    const client = createClient(agent);

    await expect(client.docker.listImages()).resolves.toHaveLength(1);
    await expect(client.docker.listNetworks()).resolves.toHaveLength(1);
    await expect(client.docker.diskUsage()).resolves.toEqual({ LayersSize: 1234 });
  });

  it('reads swarm services and nodes', async () => {
    withEnvironment();
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints/1/docker/services', method: 'GET' })
      .reply(200, [{ ID: 'svc1', Spec: { Name: 'web' } }]);
    pool
      .intercept({ path: '/api/endpoints/1/docker/nodes', method: 'GET' })
      .reply(200, [{ ID: 'node1' }]);

    const client = createClient(agent);

    await expect(client.docker.listServices()).resolves.toHaveLength(1);
    await expect(client.docker.listNodes()).resolves.toHaveLength(1);
  });

  it('removes an image by tag, sending the reference as one path segment', async () => {
    withEnvironment();
    agent
      .get(BASE_URL)
      // A registry tag's slashes and colon reach Docker as they were
      // written: Docker's route takes the rest of the path as the image
      // name, and Portainer's proxy refuses a path carrying an encoded
      // separator outright.
      .intercept({
        path: '/api/endpoints/1/docker/images/ghcr.io/owner/app:1.2',
        method: 'DELETE',
      })
      .reply(200, [{ Untagged: 'ghcr.io/owner/app:1.2' }, { Deleted: 'sha256:aaa' }]);

    const client = createClient(agent);

    await expect(client.docker.removeImage('ghcr.io/owner/app:1.2')).resolves.toEqual([
      { Untagged: 'ghcr.io/owner/app:1.2' },
      { Deleted: 'sha256:aaa' },
    ]);
    expectAllConsumed(agent);
  });

  it('never forces an image removal, so Docker still refuses one in use', async () => {
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints/1/docker/images/sha256:aaa', method: 'DELETE' })
      .reply(409, { message: 'conflict: unable to delete sha256:aaa (cannot be forced)' });

    const client = createClient(agent);
    const error = await client.docker.removeImage('sha256:aaa').catch((e: unknown) => e);

    // That refusal is the guard: it is what keeps the image Signal K runs from
    // out of reach without the plugin having to know which one that is.
    expect(error).toBeInstanceOf(PortainerError);
    expect((error as PortainerError).status).toBe(409);
  });

  it('refuses an image reference that could climb out of the docker proxy', async () => {
    // `/images/../../../stacks/3` is `/api/stacks/3` once the URL is parsed,
    // so a DELETE meant for an image would have deleted a stack — past the
    // ownership guard, the audit and the destructive gate the stack routes
    // have. There is no such image, so there is nothing to intercept: the
    // refusal happens before a request is built.
    withEnvironment();
    const client = createClient(agent);

    for (const reference of ['../../../stacks/3', 'ghcr.io/..', './app', 'ghcr.io//app']) {
      const error = await client.docker.removeImage(reference).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PortainerError);
      expect((error as PortainerError).status).toBe(400);
      expect((error as PortainerError).message).toMatch(/is not an image reference/);
    }
  });

  it('prunes untagged layers by default and every unused image only on request', async () => {
    withEnvironment();
    const pool = agent.get(BASE_URL);
    const filter = (dangling: string) =>
      `/api/endpoints/1/docker/images/prune?filters=${encodeURIComponent(
        JSON.stringify({ dangling: [dangling] }),
      )}`;
    // The filter is always sent: leaving it to Docker's default is how a
    // change of mind upstream turns a tidy-up into a loss.
    pool
      .intercept({ path: filter('true'), method: 'POST' })
      .reply(200, { ImagesDeleted: [{ Deleted: 'sha256:old' }], SpaceReclaimed: 4096 });
    pool
      .intercept({ path: filter('false'), method: 'POST' })
      .reply(200, { ImagesDeleted: null, SpaceReclaimed: 0 });

    const client = createClient(agent);

    await expect(client.docker.pruneImages()).resolves.toMatchObject({ SpaceReclaimed: 4096 });
    await expect(client.docker.pruneImages({ all: true })).resolves.toMatchObject({
      ImagesDeleted: null,
    });
    expectAllConsumed(agent);
  });

  it('drops the cached image list and disk usage after a prune', async () => {
    withEnvironment();
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints/1/docker/images/json', method: 'GET' })
      .reply(200, fixtures.images)
      .times(2);
    pool
      .intercept({
        path: `/api/endpoints/1/docker/images/prune?filters=${encodeURIComponent(
          JSON.stringify({ dangling: ['true'] }),
        )}`,
        method: 'POST',
      })
      .reply(200, { SpaceReclaimed: 1 });

    pool
      .intercept({ path: '/api/endpoints/1/docker/system/df', method: 'GET' })
      .reply(200, { LayersSize: 1024, Images: [] })
      .times(2);

    const client = createClient(agent);

    await client.docker.listImages();
    await client.docker.diskUsage();
    // Served from the cache: a second interceptor would still be pending.
    await client.docker.listImages();
    await client.docker.diskUsage();
    await client.docker.pruneImages();
    // Re-read rather than served the pre-prune snapshot, which is the whole
    // point of a table that is meant to confirm what just happened. The disk
    // usage is the figure the prune was pressed for, so it goes the same way.
    await client.docker.listImages();
    await client.docker.diskUsage();

    expectAllConsumed(agent);
  });

  it('maps a proxy failure to an actionable PortainerError', async () => {
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints/1/docker/containers/json', method: 'GET' })
      .reply(403, { message: 'forbidden' });

    const client = createClient(agent);
    const error = await client.docker.listContainers().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PortainerError);
    expect((error as PortainerError).message).toMatch(/role lacks permission/);
  });
});

describe('PortainerClient stacks', () => {
  let agent: MockAgent;

  beforeEach(() => {
    agent = createMockAgent();
  });

  afterEach(async () => {
    await agent.close();
    restoreGlobalDispatcher();
  });

  it('returns only the stacks belonging to this environment', async () => {
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);
    pool.intercept({ path: '/api/stacks', method: 'GET' }).reply(200, fixtures.stacks);

    const client = createClient(agent);
    const stacks = await client.listStacks();

    // Portainer returns every stack it knows; EndpointId 4 is a different one.
    expect(stacks.map((s) => s.Name)).toEqual(['signalk', 'from-git']);
  });

  /** stackFile resolves ownership first, then reads the stack itself. */
  const interceptOwnership = () => {
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);
    pool.intercept({ path: '/api/stacks', method: 'GET' }).reply(200, fixtures.stacks);
    pool
      .intercept({ path: '/api/stacks/3', method: 'GET' })
      .reply(200, { ...fixtures.stacks[0], Env: [{ name: 'TZ', value: 'UTC' }] });
    return pool;
  };

  it('unwraps the stack file envelope', async () => {
    interceptOwnership()
      .intercept({ path: '/api/stacks/3/file', method: 'GET' })
      .reply(200, { StackFileContent: 'services:\n  influxdb:\n' });

    const client = createClient(agent);
    await expect(client.stackFile(3)).resolves.toEqual({
      content: 'services:\n  influxdb:\n',
      env: [{ name: 'TZ', value: 'UTC' }],
    });
  });

  it('returns an empty file when Portainer omits the file content', async () => {
    interceptOwnership().intercept({ path: '/api/stacks/3/file', method: 'GET' }).reply(200, {});

    const client = createClient(agent);
    await expect(client.stackFile(3)).resolves.toMatchObject({ content: '' });
  });

  it('refuses a stack belonging to another environment', async () => {
    // The file read is registered so that its staying unconsumed is the
    // assertion: without the ownership check the client would fetch it from
    // whichever environment it is bound to.
    interceptOwnership()
      .intercept({ path: '/api/stacks/9/file', method: 'GET' })
      .reply(200, { StackFileContent: 'services:\n  elsewhere:\n' });

    const client = createClient(agent);
    // Fixture stack 9 has EndpointId 4; this client is bound to environment 1.
    const error = await client.stackFile(9).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PortainerError);
    expect((error as PortainerError).status).toBe(404);
    expect((error as PortainerError).message).toMatch(/does not belong to this environment/);
    // The file was never requested: its interceptor is still pending.
    expectNotRequested(agent, '/api/stacks/9/file');
  });
});

describe('logQuery', () => {
  const parsed = (query: string) => Object.fromEntries(new URLSearchParams(query));

  it('always bounds the read', () => {
    // A container running for a year holds gigabytes; an unbounded read would
    // carry the whole thing through memory.
    expect(parsed(logQuery())).toMatchObject({ tail: String(DEFAULT_LOG_TAIL) });
  });

  it('clamps a tail larger than the ceiling', () => {
    expect(parsed(logQuery({ tail: 10_000_000 })).tail).toBe(String(MAX_LOG_TAIL));
  });

  it('rejects a nonsensical tail rather than sending it', () => {
    expect(parsed(logQuery({ tail: 0 })).tail).toBe(String(DEFAULT_LOG_TAIL));
    expect(parsed(logQuery({ tail: -5 })).tail).toBe('1');
    expect(parsed(logQuery({ tail: Number.NaN })).tail).toBe(String(DEFAULT_LOG_TAIL));
  });

  it('asks for both streams by default', () => {
    expect(parsed(logQuery())).toMatchObject({ stdout: 'true', stderr: 'true' });
  });

  it('still asks for something when the caller turns both off', () => {
    // Docker answers 400 for a log request that wants neither stream, which
    // would surface as a failure about a request nobody made.
    expect(parsed(logQuery({ stdout: false, stderr: false }))).toMatchObject({ stdout: 'true' });
  });

  it('carries since and timestamps only when asked', () => {
    expect(parsed(logQuery({ since: 1_700_000_000, timestamps: true }))).toMatchObject({
      since: '1700000000',
      timestamps: 'true',
    });
    expect(parsed(logQuery())).not.toHaveProperty('since');
    expect(parsed(logQuery())).not.toHaveProperty('timestamps');
  });

  it('adds follow only for a stream', () => {
    expect(parsed(logQuery({}, true))).toMatchObject({ follow: 'true' });
    expect(parsed(logQuery({}, false))).not.toHaveProperty('follow');
  });
});

describe('PortainerClient event stream', () => {
  let agent: MockAgent;

  beforeEach(() => {
    agent = createMockAgent();
  });

  afterEach(async () => {
    await agent.close();
    restoreGlobalDispatcher();
  });

  const eventPath = `/api/endpoints/1/docker/events?filters=${encodeURIComponent(
    JSON.stringify({ type: ['container'] }),
  )}`;

  const withEnvironment = () =>
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);

  it('asks Docker for container events only', async () => {
    // Images and networks change nothing this plugin publishes, and every
    // event that crosses a boat's link is bandwidth.
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: eventPath, method: 'GET' })
      .reply(200, '{"Type":"container","Action":"start","Actor":{"ID":"abc"}}\n');

    const events = await createClient(agent).docker.eventStream(new AbortController().signal);

    const collected = [];
    for await (const event of events) collected.push(event);
    expect(collected).toEqual([{ Type: 'container', Action: 'start', Actor: { ID: 'abc' } }]);
    expectAllConsumed(agent);
  });

  it('skips a line that is not an event rather than ending the subscription', async () => {
    // A proxy that injects a keep-alive newline, or a blank line between
    // events, is not a reason to stop watching for the rest of the voyage.
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: eventPath, method: 'GET' })
      .reply(
        200,
        '\n{"Type":"container","Action":"die"}\nnot json\n{"Type":"container","Action":"start"}\n',
      );

    const events = await createClient(agent).docker.eventStream(new AbortController().signal);

    const actions = [];
    for await (const event of events) actions.push(event.Action);
    expect(actions).toEqual(['die', 'start']);
  });

  it('skips a line that parses to something that is not an event', async () => {
    // `null` parses, and the cast would not have caught it: the first read of
    // `.Type` on it throws, which would tear down a healthy stream over one
    // line something in the middle wrote.
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: eventPath, method: 'GET' })
      .reply(200, 'null\n123\n"text"\n{"Type":"container","Action":"start"}\n');

    const events = await createClient(agent).docker.eventStream(new AbortController().signal);

    const actions = [];
    for await (const event of events) actions.push(event.Action);
    expect(actions).toEqual(['start']);
  });

  it('gives up on a handshake that never completes', async () => {
    // The body is meant to stay open, but opening it still has to end
    // somewhere, or a Portainer that accepts the connection and says nothing
    // holds the request until the process restarts.
    withEnvironment();
    agent
      .get(BASE_URL)
      .intercept({ path: eventPath, method: 'GET' })
      .reply(200, Buffer.alloc(0))
      .delay(2_000);

    await expect(
      createClient(agent, { timeoutMs: 50 }).docker.eventStream(new AbortController().signal),
    ).rejects.toBeInstanceOf(PortainerError);
  });
});

describe('PortainerClient log streams', () => {
  let agent: MockAgent;

  beforeEach(() => {
    agent = createMockAgent();
  });

  afterEach(async () => {
    await agent.close();
    restoreGlobalDispatcher();
  });

  const streamPath =
    '/api/endpoints/1/docker/containers/abc/logs?stdout=true&stderr=true&tail=200&follow=true';

  it('gives up on a handshake that never completes', async () => {
    // A follow stream has no request timeout — it is meant to stay open — but
    // opening it still has to end somewhere, or a Portainer that accepts the
    // connection and then says nothing holds the request until the process
    // restarts.
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);
    agent
      .get(BASE_URL)
      .intercept({ path: streamPath, method: 'GET' })
      .reply(200, Buffer.alloc(0))
      .delay(2_000);

    const client = createClient(agent, { timeoutMs: 50 });
    const forever = new AbortController();

    await expect(client.docker.logStream('abc', forever.signal)).rejects.toBeInstanceOf(
      PortainerError,
    );
  });

  it('waits for an Edge tunnel as long as any other read does', async () => {
    // Opening the tunnel takes the agent's next check-in. The streams had a
    // handshake timer of their own, which did not know that.
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [{ ...fixtures.localEnvironment, Type: 4, EdgeCheckinInterval: 5 }]);
    agent
      .get(BASE_URL)
      .intercept({ path: streamPath, method: 'GET' })
      .reply(200, 'tunnelled\n')
      .delay(200);

    const client = createClient(agent, { timeoutMs: 50 });
    const frames = await client.docker.logStream('abc', new AbortController().signal);

    const text = [];
    for await (const frame of frames) text.push(frame.text);
    expect(text.join('')).toBe('tunnelled\n');
  });

  it('reports a one-shot read that dies midway as the link, not as a crash', async () => {
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);
    const client = createClient(agent);
    await client.environmentId();
    const body = new ReadableStream({
      pull: (controller) => controller.error(new TypeError('terminated')),
    });
    jest
      .spyOn(client as unknown as { send: () => Promise<Response> }, 'send')
      .mockResolvedValue(new Response(body));

    await expect(client.docker.logs('abc')).rejects.toMatchObject({
      name: 'PortainerError',
      status: 0,
    });
  });

  it('leaves the open stream to the caller once the handshake is through', async () => {
    agent
      .get(BASE_URL)
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);
    agent.get(BASE_URL).intercept({ path: streamPath, method: 'GET' }).reply(200, 'plain output\n');

    // The handshake timer must not still be armed against the body: a stream
    // that outlives the timeout is the normal case, not a failure.
    const client = createClient(agent, { timeoutMs: 50 });
    const frames = await client.docker.logStream('abc', new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 120));

    const collected = [];
    for await (const frame of frames) collected.push(frame);
    expect(collected).toEqual([{ stream: 'stdout', text: 'plain output\n' }]);
  });
});
