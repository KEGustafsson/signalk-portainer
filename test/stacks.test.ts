import type { MockAgent } from 'undici';
import { PortainerError } from '../src/errors';
import * as fixtures from './fixtures';
import { BASE_URL, createClient, createMockAgent, restoreGlobalDispatcher } from './support';

/** The paths of the interceptors nothing consumed, as plain strings. */
const pendingPaths = (agent: MockAgent): string[] =>
  agent.pendingInterceptors().map((interceptor) => String(interceptor.path));

describe('PortainerClient stack writes', () => {
  let agent: MockAgent;

  beforeEach(() => {
    agent = createMockAgent();
  });

  afterEach(async () => {
    await agent.close();
    restoreGlobalDispatcher();
  });

  /**
   * Every stack write resolves the environment and the stack list first: a
   * stack id means nothing until it is known to belong here.
   */
  const withStacks = (info = fixtures.standaloneInfo) => {
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);
    pool.intercept({ path: '/api/stacks', method: 'GET' }).reply(200, fixtures.stacks);
    // The writes that echo a record back to preserve it read the stack itself
    // as well, rather than trust a list cached for fifteen seconds. Registered
    // for every fixture stack, and an unused interceptor is not an error.
    for (const stack of fixtures.stacks) {
      pool.intercept({ path: `/api/stacks/${stack.Id}`, method: 'GET' }).reply(200, stack);
    }
    // Only a create needs it, but an unused interceptor is not an error.
    pool
      .intercept({ path: '/api/endpoints/1/docker/info', method: 'GET' })
      .reply(200, info)
      .times(2);
    // /api/system/status, which is what the client asks for: registered under
    // the older /api/status the probe always failed and capabilities() quietly
    // swallowed it, so these tests never exercised the version at all.
    pool.intercept({ path: '/api/system/status', method: 'GET' }).reply(200, { Version: '2.21.0' });
    return pool;
  };

  const jsonBody = (body: unknown): Record<string, unknown> =>
    JSON.parse(String(body)) as Record<string, unknown>;

  it('starts a stack against its own environment', async () => {
    const pool = withStacks();
    pool
      .intercept({ path: '/api/stacks/3/start?endpointId=1', method: 'POST' })
      .reply(200, fixtures.stacks[0]);

    const client = createClient(agent);
    await expect(client.startStack(3)).resolves.toBeUndefined();
    // endpointId is not optional in practice: without it Portainer cannot tell
    // which environment the stack belongs to and refuses the call.
    expect(pendingPaths(agent).filter((path) => path.includes('/start'))).toHaveLength(0);
  });

  it('answers a delete that carries no body at all', async () => {
    // Portainer answers a stack delete with 204 and nothing else; parsing that
    // as JSON would fail a write that in fact succeeded.
    const pool = withStacks();
    pool.intercept({ path: '/api/stacks/3?endpointId=1', method: 'DELETE' }).reply(204, '');

    const client = createClient(agent);

    await expect(client.deleteStack(3)).resolves.toBeUndefined();
  });

  it('deletes a stack without pretending to touch its volumes', async () => {
    // Portainer CE's stack delete takes no volume option — its teardown runs
    // `compose down` with no down-options — and Go ignores unknown query
    // parameters. Sending one would report a removal that never happened, so
    // the request carries nothing but the environment.
    const pool = withStacks();
    let asked = '';
    pool
      .intercept({
        path: (value: string) => {
          if (!value.startsWith('/api/stacks/3')) return false;
          asked = value;
          return true;
        },
        method: 'DELETE',
      })
      .reply(204, '');

    const client = createClient(agent);

    await expect(client.deleteStack(3)).resolves.toBeUndefined();
    expect(asked).toBe('/api/stacks/3?endpointId=1');
    expect(asked).not.toContain('removeVolumes');
  });

  it('sends the new file with prune and pull stated rather than defaulted', async () => {
    const pool = withStacks();
    let body: Record<string, unknown> = {};
    pool
      .intercept({
        path: '/api/stacks/3?endpointId=1',
        method: 'PUT',
        body: (value: string) => {
          body = jsonBody(value);
          return true;
        },
      })
      .reply(200, fixtures.stacks[0]);

    const client = createClient(agent);
    await client.updateStack(3, { content: 'services:\n  web:\n', prune: false });

    expect(body.StackFileContent).toBe('services:\n  web:\n');
    // A compose file that lost a service by accident must not take the service
    // with it, so pruning is never inherited from Portainer's default.
    expect(body.Prune).toBe(false);
    expect(body.PullImage).toBe(false);
  });

  it('keeps the environment a stack already had when none is given', async () => {
    const pool = withStacks();
    let body: Record<string, unknown> = {};
    pool
      .intercept({
        path: '/api/stacks/3?endpointId=1',
        method: 'PUT',
        body: (value: string) => {
          body = jsonBody(value);
          return true;
        },
      })
      .reply(200, fixtures.stacks[0]);

    const client = createClient(agent);
    await client.updateStack(3, { content: 'services:\n  web:\n' });

    // Sending an empty Env would silently unset every variable the stack runs
    // with — an edit to the file is not a statement about the environment.
    expect(body.Env).toEqual([{ name: 'TZ', value: 'Europe/Helsinki' }]);
  });

  it('drops an environment entry with no name rather than sending it', async () => {
    const pool = withStacks();
    let body: Record<string, unknown> = {};
    pool
      .intercept({
        path: '/api/stacks/3?endpointId=1',
        method: 'PUT',
        body: (value: string) => {
          body = jsonBody(value);
          return true;
        },
      })
      .reply(200, fixtures.stacks[0]);

    const client = createClient(agent);
    await client.updateStack(3, {
      content: 'services:\n',
      env: [
        { name: 'TZ', value: 'UTC' },
        { name: '', value: 'orphan' },
      ],
    });

    expect(body.Env).toEqual([{ name: 'TZ', value: 'UTC' }]);
  });

  it('refuses to update a stack that is deployed from a repository', async () => {
    const pool = withStacks();
    // The write that must not happen, registered so it can be asserted
    // unconsumed below. Filtering the pending set for a path nothing ever
    // registered passes whether or not the request was made.
    pool
      .intercept({ path: '/api/stacks/5?endpointId=1', method: 'PUT' })
      .reply(200, fixtures.stacks[2]);

    const client = createClient(agent);
    const error = await client
      .updateStack(5, { content: 'services:\n' })
      .catch((cause: unknown) => cause);

    // Portainer's update handler detaches the stack from git and clears its
    // auto-update settings. Nothing in the request says so, and the stack
    // quietly stops being what the repository describes.
    expect(error).toBeInstanceOf(PortainerError);
    expect((error as PortainerError).status).toBe(400);
    expect((error as PortainerError).hint).toMatch(/detach it from git/);
    // Both unconsumed: the fresh read, because a git stack is refused from
    // the list alone, and the write, because it is refused at all.
    expect(pendingPaths(agent)).toContain('/api/stacks/5');
    expect(pendingPaths(agent)).toContain('/api/stacks/5?endpointId=1');
  });

  /**
   * From 2.42 Portainer answers a deploy at once and does the work afterwards,
   * so what happened is only known by asking until it settles.
   */
  describe('a deploy that runs in the background', () => {
    const DEPLOYING = { ...fixtures.stacks[0], Status: 3 };

    beforeEach(() => {
      // The two seconds between polls, taken out without touching the budgets.
      const real = setTimeout;
      jest
        .spyOn(global, 'setTimeout')
        .mockImplementation((run: () => void, ms?: number) => real(run, ms === 2_000 ? 0 : ms));
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    const deploying = () => {
      const pool = withStacks();
      pool.intercept({ path: '/api/stacks/3?endpointId=1', method: 'PUT' }).reply(200, DEPLOYING);
      return pool;
    };
    const poll = (pool: ReturnType<typeof deploying>) =>
      pool.intercept({ path: '/api/stacks/3', method: 'GET' });
    const deploy = (client = createClient(agent)) =>
      client.updateStack(3, { content: 'services:\n' });

    it('is waited for, across a poll the link dropped', async () => {
      // One lost packet used to report a deploy that was going fine as a
      // Portainer that could not be reached.
      const pool = deploying();
      poll(pool).replyWithError(new Error('ECONNRESET'));
      poll(pool).reply(200, { ...DEPLOYING, Status: 1 });

      await expect(deploy()).resolves.toBeUndefined();
      expect(pendingPaths(agent)).not.toContain('/api/stacks/3');
    });

    it('stops asking a Portainer that has gone', async () => {
      const pool = deploying();
      poll(pool).replyWithError(new Error('ECONNREFUSED')).persist();

      await expect(deploy()).rejects.toMatchObject({ status: 0 });
    });

    it('reports a failure in Portainer’s words, and forgets the list from while it ran', async () => {
      const pool = deploying();
      const client = createClient(agent);
      poll(pool).reply(200, async () => {
        // The panel's own poll, landing mid-deploy and caching what it saw.
        await client.listStacks();
        return JSON.stringify({
          ...DEPLOYING,
          Status: 4,
          DeploymentStatus: [{ Message: 'manifest unknown' }],
        });
      });
      pool.intercept({ path: '/api/stacks', method: 'GET' }).reply(200, [DEPLOYING]);
      pool
        .intercept({ path: '/api/stacks', method: 'GET' })
        .reply(200, [{ ...DEPLOYING, Status: 4 }]);

      await expect(deploy(client)).rejects.toThrow('manifest unknown');
      expect((await client.listStacks())[0]?.Status).toBe(4);
    });
  });

  describe('auto-update', () => {
    /** A git stack with everything the route would overwrite if not echoed. */
    const gitStack = {
      Id: 5,
      Name: 'from-git',
      Type: 2,
      EndpointId: 1,
      Status: 1,
      Env: [
        { name: 'TZ', value: 'Europe/Helsinki' },
        { name: 'MMSI', value: '230123456' },
      ],
      GitConfig: {
        URL: 'https://example.test/boat/stacks',
        ReferenceName: 'refs/heads/main',
        TLSSkipVerify: true,
        Authentication: { Username: 'deploy', GitCredentialID: 4 },
      },
    };

    /**
     * The stack list and the single-stack read, in the shape a test wants.
     *
     * Both, because the write reads the list for the ownership refusal and
     * then the stack itself for the record it echoes back — the list is cached
     * for 15 seconds and would otherwise hand over a stale one.
     */
    const withGitStack = (overrides: Record<string, unknown> = {}) => {
      const pool = agent.get(BASE_URL);
      pool
        .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
        .reply(200, [fixtures.localEnvironment]);
      pool
        .intercept({ path: '/api/stacks', method: 'GET' })
        .reply(200, [{ ...gitStack, ...overrides }]);
      pool
        .intercept({ path: '/api/stacks/5', method: 'GET' })
        .reply(200, { ...gitStack, ...overrides });
      return pool;
    };

    /** Captures the body the write sent. */
    const capture = (pool: ReturnType<typeof withGitStack>) => {
      const sent: { body?: Record<string, unknown> } = {};
      pool
        .intercept({ path: '/api/stacks/5/git?endpointId=1', method: 'POST' })
        .reply(200, (opts) => {
          sent.body = jsonBody(opts.body);
          return {};
        });
      return sent;
    };

    it('does not destroy the rest of the stack on the way past', async () => {
      // The route this uses assigns the branch, the environment, the TLS
      // setting and the git credentials straight from the payload, with no
      // field that means "leave that alone". A request that talked only about
      // auto-update would blank the branch, drop both variables and delete the
      // credentials the stack clones with — so every one of them goes back
      // exactly as it came, and the password blank, which is how this API is
      // told to keep the one it holds.
      const pool = withGitStack();
      const sent = capture(pool);

      await createClient(agent).stackAutoUpdate(5, { interval: '30m' });

      expect(sent.body).toEqual({
        AutoUpdate: { Interval: '30m', ForceUpdate: false, ForcePullImage: false },
        Env: [
          { name: 'TZ', value: 'Europe/Helsinki' },
          { name: 'MMSI', value: '230123456' },
        ],
        RepositoryReferenceName: 'refs/heads/main',
        TLSSkipVerify: true,
        Prune: false,
        RepositoryAuthentication: true,
        RepositoryUsername: 'deploy',
        RepositoryPassword: '',
      });
    });

    it('sends the swarm prune option back as it found it', async () => {
      // Swarm rewrites the stack's own option from this field; a stack pruning
      // on redeploy would otherwise stop doing so the moment anyone touched
      // its schedule.
      const pool = withGitStack({ Type: 1, Option: { Prune: true } });
      const sent = capture(pool);

      await createClient(agent).stackAutoUpdate(5, { interval: '1h' });

      expect(sent.body?.Prune).toBe(true);
    });

    it('says nothing about credentials for a repository that needs none', async () => {
      const pool = withGitStack({
        GitConfig: { URL: 'https://example.test/boat/stacks', ReferenceName: 'refs/heads/main' },
      });
      const sent = capture(pool);

      await createClient(agent).stackAutoUpdate(5, { interval: '1h' });

      // Not `false` with empty strings beside it: the route reads the flag and
      // clears what it holds either way, and a public repository has nothing
      // to keep.
      expect(sent.body?.RepositoryAuthentication).toBe(false);
      expect(sent.body).not.toHaveProperty('RepositoryUsername');
      expect(sent.body?.TLSSkipVerify).toBe(false);
    });

    it('mints a webhook id and hands back the one it used', async () => {
      const pool = withGitStack();
      const sent = capture(pool);

      const state = await createClient(agent).stackAutoUpdate(5, { webhook: true });

      const asked = sent.body?.AutoUpdate as Record<string, unknown>;
      // Portainer refuses anything that is not a UUID, and generates none of
      // its own — the id is the client's to make.
      expect(String(asked.Webhook)).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      expect(asked).not.toHaveProperty('Interval');
      expect(state.webhook).toBe(asked.Webhook);
      expect(state.interval).toBeUndefined();
    });

    it('mints one for a stack that only polls, whose webhook is an empty string', async () => {
      // Portainer's field has no omitempty. Read as "it has one", the request
      // carried a blank webhook and the box was ticked over nothing.
      const pool = withGitStack({ AutoUpdate: { Interval: '30m', Webhook: '' } });
      const sent = capture(pool);

      const state = await createClient(agent).stackAutoUpdate(5, { webhook: true });

      expect(state.webhook).toMatch(/^[0-9a-f-]{36}$/);
      expect((sent.body?.AutoUpdate as Record<string, unknown>).Webhook).toBe(state.webhook);
    });

    it.each([
      ['2.43.0', { interval: '30m' }, false],
      ['2.44.0', { interval: '30m' }, true],
      // Turning it off is what an operator reaches for when a stack keeps
      // redeploying itself, so it matters most that this one is not silent.
      ['2.45.6', {}, true],
      ['2.45.6', { webhook: true }, true],
    ])('says on Portainer %s when %j does not reach the schedule', async (version, ask, says) => {
      // From 2.44 the repository's Source holds the schedule. The stack's own
      // interval is stored, reported back, and never read.
      const pool = withGitStack({ AutoUpdate: { Interval: '5m', Webhook: '' } });
      capture(pool);
      pool
        .intercept({ path: '/api/endpoints/1/docker/info', method: 'GET' })
        .reply(200, fixtures.standaloneInfo);
      pool
        .intercept({ path: '/api/system/status', method: 'GET' })
        .reply(200, { Version: version });

      const state = await createClient(agent).stackAutoUpdate(5, ask);

      expect(state.pollsElsewhere).toBe(says);
    });

    it('keeps a webhook the stack already has rather than reissuing it', async () => {
      // The URL is already configured wherever it fires from. Turning polling
      // on as well is no reason to break it.
      const held = '05de31a2-79fa-4644-9c12-faa67e5c49f0';
      const pool = withGitStack({ AutoUpdate: { Webhook: held } });
      const sent = capture(pool);

      const state = await createClient(agent).stackAutoUpdate(5, {
        webhook: true,
        interval: '2h',
        pullImage: true,
      });

      expect(sent.body?.AutoUpdate).toEqual({
        Interval: '2h',
        Webhook: held,
        ForceUpdate: false,
        ForcePullImage: true,
      });
      expect(state).toMatchObject({
        interval: '2h',
        webhook: held,
        pullImage: true,
        force: false,
      });
    });

    it('turns auto-update off with a null, which is what the route reads', async () => {
      const pool = withGitStack({ AutoUpdate: { Interval: '5m', JobID: '12' } });
      const sent = capture(pool);

      const state = await createClient(agent).stackAutoUpdate(5, {});

      // Not an empty object: Portainer refuses a record carrying neither a
      // webhook nor an interval, and null is what it reads as "none".
      expect(sent.body?.AutoUpdate).toBeNull();
      expect(state).toEqual({ pullImage: false, force: false, pollsElsewhere: false });
    });

    it('refuses a stack that has no repository, rather than passing it on', async () => {
      // Portainer answers this with a 500 about its own datastore, and only a
      // git stack can carry the setting in the first place: its create routes
      // accept it on the repository ones and nowhere else.
      const pool = agent.get(BASE_URL);
      pool
        .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
        .reply(200, [fixtures.localEnvironment]);
      pool.intercept({ path: '/api/stacks', method: 'GET' }).reply(200, fixtures.stacks);
      // The fresh read and the write, both registered so that the refusal is
      // asserted as these going unconsumed. Filtering the pending set for a
      // path nobody registered finds nothing either way.
      pool.intercept({ path: '/api/stacks/3', method: 'GET' }).reply(200, fixtures.stacks[0]);
      pool
        .intercept({ path: '/api/stacks/3/git?endpointId=1', method: 'POST' })
        .reply(200, fixtures.stacks[0]);

      const error = await createClient(agent)
        .stackAutoUpdate(3, { interval: '1h' })
        .catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(PortainerError);
      expect((error as PortainerError).status).toBe(400);
      expect((error as PortainerError).message).toMatch(/not deployed from a repository/);
      expect(pendingPaths(agent)).toContain('/api/stacks/3');
      expect(pendingPaths(agent)).toContain('/api/stacks/3/git?endpointId=1');
    });

    it('refuses an interval Portainer would take but nobody meant', async () => {
      // `time.ParseDuration` reads every one of these, and Portainer's
      // scheduler never looks at the value — `0s` starts a job that fetches
      // the repository as fast as the link allows. On a boat that is a bill.
      const client = createClient(agent);
      for (const interval of ['0s', '30s', '59s', '0m']) {
        withGitStack();
        const error = await client
          .stackAutoUpdate(5, { interval })
          .catch((cause: unknown) => cause);

        expect(error).toBeInstanceOf(PortainerError);
        expect((error as PortainerError).status).toBe(400);
        expect((error as PortainerError).message).toMatch(/too often/);
      }
    });

    it('refuses an interval that is not a duration at all', async () => {
      const client = createClient(agent);
      // The last two are Go durations this deliberately does not take: a day
      // is not a unit `time.ParseDuration` knows, and milliseconds are all
      // below the floor anyway.
      for (const interval of ['soon', '30', '5x', '30m1h', '1d', '1000ms']) {
        withGitStack();
        const error = await client
          .stackAutoUpdate(5, { interval })
          .catch((cause: unknown) => cause);

        expect(error).toBeInstanceOf(PortainerError);
        expect((error as PortainerError).message).toMatch(/is not an interval/);
      }
    });

    it('echoes the stack as it is now, not as the cached list had it', async () => {
      // The list is cached for fifteen seconds and a stack write does not
      // retire it. Left to that, a variable or a branch changed in
      // Portainer's own UI a moment ago would be reverted by the very payload
      // written to preserve it.
      const pool = agent.get(BASE_URL);
      pool
        .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
        .reply(200, [fixtures.localEnvironment]);
      pool.intercept({ path: '/api/stacks', method: 'GET' }).reply(200, [gitStack]);
      pool.intercept({ path: '/api/stacks/5', method: 'GET' }).reply(200, {
        ...gitStack,
        Env: [{ name: 'TZ', value: 'UTC' }],
        GitConfig: { ...gitStack.GitConfig, ReferenceName: 'refs/heads/winter' },
      });
      const sent = capture(pool);

      await createClient(agent).stackAutoUpdate(5, { interval: '1h' });

      expect(sent.body?.Env).toEqual([{ name: 'TZ', value: 'UTC' }]);
      expect(sent.body?.RepositoryReferenceName).toBe('refs/heads/winter');
    });

    it('does not claim flags Portainer has nowhere to keep', async () => {
      // With neither trigger on there is no record to carry them, so the
      // answer would otherwise describe a state Portainer is not in.
      const pool = withGitStack();
      const sent = capture(pool);

      const state = await createClient(agent).stackAutoUpdate(5, { pullImage: true, force: true });

      expect(sent.body?.AutoUpdate).toBeNull();
      expect(state).toEqual({ pullImage: false, force: false, pollsElsewhere: false });
    });

    it('takes the compound durations Go writes', async () => {
      const pool = withGitStack();
      const sent = capture(pool);

      await createClient(agent).stackAutoUpdate(5, { interval: '1h30m' });

      expect((sent.body?.AutoUpdate as Record<string, unknown>).Interval).toBe('1h30m');
    });
  });

  it('redeploys a git stack from the reference it was deployed from', async () => {
    const pool = withStacks();
    let body: Record<string, unknown> = {};
    pool
      .intercept({
        path: '/api/stacks/5/git/redeploy?endpointId=1',
        method: 'PUT',
        body: (value: string) => {
          body = jsonBody(value);
          return true;
        },
      })
      .reply(200, fixtures.stacks[2]);

    const client = createClient(agent);
    await client.redeployStack(5, { pullImage: true });

    expect(body.RepositoryReferenceName).toBe('refs/heads/main');
    expect(body.PullImage).toBe(true);
    expect(body.RepositoryAuthentication).toBe(false);
  });

  it('updates with the environment the stack has now, not the cached one', async () => {
    // The environment is echoed back to preserve it, which is the whole point
    // of reading it — so reading a copy up to fifteen seconds old would have
    // this request revert a variable changed in Portainer's own UI meanwhile.
    // The write does retire that cache, but only after sending.
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);
    pool.intercept({ path: '/api/stacks', method: 'GET' }).reply(200, fixtures.stacks);
    pool
      .intercept({ path: '/api/stacks/3', method: 'GET' })
      .reply(200, { ...fixtures.stacks[0], Env: [{ name: 'TZ', value: 'UTC' }] });
    let body: Record<string, unknown> = {};
    pool.intercept({ path: '/api/stacks/3?endpointId=1', method: 'PUT' }).reply(200, (opts) => {
      body = jsonBody(opts.body);
      return {};
    });

    await createClient(agent).updateStack(3, { content: 'services:\n' });

    expect(body.Env).toEqual([{ name: 'TZ', value: 'UTC' }]);
  });

  it('redeploys against the branch and credentials the stack has now', async () => {
    // Same hazard on the redeploy: the branch, the environment and the stored
    // credentials are all sent back to keep them, so all three have to be read
    // as they are rather than as the list last saw them.
    const pool = agent.get(BASE_URL);
    pool
      .intercept({ path: '/api/endpoints?excludeSnapshots=true', method: 'GET' })
      .reply(200, [fixtures.localEnvironment]);
    pool.intercept({ path: '/api/stacks', method: 'GET' }).reply(200, fixtures.stacks);
    pool.intercept({ path: '/api/stacks/5', method: 'GET' }).reply(200, {
      ...fixtures.stacks[2],
      Env: [{ name: 'MMSI', value: '230123456' }],
      GitConfig: {
        URL: 'https://example.test/boat/stacks',
        ReferenceName: 'refs/heads/winter',
        Authentication: { Username: 'deploy', GitCredentialID: 4 },
      },
    });
    let body: Record<string, unknown> = {};
    pool
      .intercept({ path: '/api/stacks/5/git/redeploy?endpointId=1', method: 'PUT' })
      .reply(200, (opts) => {
        body = jsonBody(opts.body);
        return {};
      });

    await createClient(agent).redeployStack(5);

    expect(body.RepositoryReferenceName).toBe('refs/heads/winter');
    expect(body.Env).toEqual([{ name: 'MMSI', value: '230123456' }]);
    // Stored credentials asked for by name with a blank password, which is how
    // this API is told to keep the one it holds.
    expect(body.RepositoryAuthentication).toBe(true);
    expect(body.RepositoryUsername).toBe('deploy');
    expect(body.RepositoryPassword).toBe('');
  });

  it('refuses to redeploy a stack that has no repository', async () => {
    const pool = withStacks();
    // As above: the write is registered so that it still being pending is the
    // assertion, rather than a filter that matches nothing either way.
    pool
      .intercept({ path: '/api/stacks/3/git/redeploy?endpointId=1', method: 'PUT' })
      .reply(200, fixtures.stacks[0]);

    const client = createClient(agent);
    const error = await client.redeployStack(3).catch((cause: unknown) => cause);

    // Portainer answers this with a complaint about a field the operator never
    // filled in; saying it here gives them something to act on.
    expect(error).toBeInstanceOf(PortainerError);
    expect((error as PortainerError).status).toBe(400);
    expect((error as PortainerError).message).toMatch(/not deployed from a repository/);
    expect(pendingPaths(agent)).toContain('/api/stacks/3');
    expect(pendingPaths(agent)).toContain('/api/stacks/3/git/redeploy?endpointId=1');
  });

  it('refuses every write against a stack in another environment', async () => {
    const client = createClient(agent);

    for (const attempt of [
      () => {
        withStacks();
        return client.stopStack(9);
      },
      () => {
        withStacks();
        return client.updateStack(9, { content: 'services:\n' });
      },
      () => {
        withStacks();
        return client.deleteStack(9);
      },
    ]) {
      const error = await attempt().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(PortainerError);
      expect((error as PortainerError).status).toBe(404);
    }
    // Nothing was ever asked of the stack itself. The per-stack interceptor is
    // registered and must still be *unconsumed*: a stack in another
    // environment is refused from the list alone, so the fresh read the
    // echoing writes make is never reached. Asserted this way round because
    // the filter finding nothing would pass whether or not the read happened.
    // One per attempt: `toBeGreaterThan(0)` would still pass if the guard
    // stopped short-circuiting all but one of them.
    expect(pendingPaths(agent).filter((path) => path === '/api/stacks/9')).toHaveLength(3);
  });

  it('creates a standalone stack on a daemon that is not a swarm', async () => {
    const pool = withStacks();
    let body: Record<string, unknown> = {};
    pool
      .intercept({
        path: '/api/stacks/create/standalone/string?endpointId=1',
        method: 'POST',
        body: (value: string) => {
          body = jsonBody(value);
          return true;
        },
      })
      .reply(200, { Id: 11, Name: 'new', Type: 2, EndpointId: 1 });

    const client = createClient(agent);
    const created = await client.createStackFromString({
      name: 'new',
      content: 'services:\n  web:\n',
    });

    expect(created?.Id).toBe(11);
    expect(body.Name).toBe('new');
    // No SwarmID on a standalone daemon: Portainer rejects the field there.
    expect(body).not.toHaveProperty('SwarmID');
  });

  it('creates a swarm stack with the swarm id the daemon reports', async () => {
    const pool = withStacks(fixtures.swarmInfo);
    let body: Record<string, unknown> = {};
    pool
      .intercept({
        path: '/api/stacks/create/swarm/string?endpointId=1',
        method: 'POST',
        body: (value: string) => {
          body = jsonBody(value);
          return true;
        },
      })
      .reply(200, { Id: 12, Name: 'swarmed', Type: 1, EndpointId: 1 });

    const client = createClient(agent);
    await client.createStackFromString({ name: 'swarmed', content: 'services:\n' });

    expect(body.SwarmID).toBe('abc123swarmcluster');
    // The version probe really ran: an unconsumed interceptor here means the
    // capability probe failed and nobody noticed.
    await expect(client.capabilities()).resolves.toMatchObject({ portainerVersion: '2.21.0' });
    expect(pendingPaths(agent)).not.toContain('/api/system/status');
  });

  it('creates from a repository, sending credentials only when there are some', async () => {
    const pool = withStacks();
    let body: Record<string, unknown> = {};
    pool
      .intercept({
        path: '/api/stacks/create/standalone/repository?endpointId=1',
        method: 'POST',
        body: (value: string) => {
          body = jsonBody(value);
          return true;
        },
      })
      .reply(200, { Id: 13, Name: 'gitted', Type: 2, EndpointId: 1 });

    const client = createClient(agent);
    await client.createStackFromRepository({
      name: 'gitted',
      repositoryUrl: 'https://example.test/boat/stacks',
      reference: 'refs/heads/main',
      composeFile: 'boat/docker-compose.yml',
    });

    expect(body.RepositoryURL).toBe('https://example.test/boat/stacks');
    expect(body.RepositoryReferenceName).toBe('refs/heads/main');
    expect(body.ComposeFile).toBe('boat/docker-compose.yml');
    expect(body.RepositoryAuthentication).toBe(false);
    expect(body).not.toHaveProperty('RepositoryPassword');
  });

  it('gives a deploy longer to answer than a read gets', async () => {
    // Portainer answers a stack write only once compose has finished pulling
    // and starting, which is minutes for anything with an image to fetch. Held
    // to the read budget the request aborts while the deploy carries on and
    // succeeds, so the operator is told the instance is unreachable and then
    // finds the stack running.
    const pool = withStacks();
    pool
      .intercept({ path: '/api/stacks/3?endpointId=1', method: 'PUT' })
      .reply(200, fixtures.stacks[0])
      .delay(150);

    const client = createClient(agent, { timeoutMs: 50 });

    await expect(client.updateStack(3, { content: 'services:\n' })).resolves.toBeUndefined();
  });

  it('still gives up on a write that outlives the write budget', async () => {
    // The budget is a bound, not an absence of one: a Portainer that accepts
    // the request and never answers must not hold the connection for ever.
    const pool = withStacks();
    pool
      .intercept({ path: '/api/stacks/3?endpointId=1', method: 'PUT' })
      .reply(200, fixtures.stacks[0])
      .delay(150);

    const client = createClient(agent, { timeoutMs: 50, writeTimeoutMs: 60 });

    await expect(client.updateStack(3, { content: 'services:\n' })).rejects.toBeInstanceOf(
      PortainerError,
    );
  });

  it('survives a create whose answer is not a stack', async () => {
    const pool = withStacks();
    pool
      .intercept({ path: '/api/stacks/create/standalone/string?endpointId=1', method: 'POST' })
      .reply(200, 'deployed');

    const client = createClient(agent);

    // The stack was created either way; there is simply nothing to report back.
    await expect(
      client.createStackFromString({ name: 'new', content: 'services:\n' }),
    ).resolves.toBeUndefined();
  });
});
