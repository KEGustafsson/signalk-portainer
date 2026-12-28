import { openConsole, ticketOf, type ConsoleEndpoint } from '../src/console';
import { RELAY_CLOSE, type RelaySocket } from '../src/execrelay';
import { ConsoleSessions } from '../src/consolesessions';
import { ExecTickets } from '../src/exectickets';
import type { InstanceRegistry } from '../src/registry';
import { StreamLimiter } from '../src/streamlimit';

/** Every `ws` socket the module under test asked for, and what it asked for. */
const mockSockets: { url: string; options: Record<string, unknown>; terminated: boolean }[] = [];
/**
 * When set, a socket accepts the connection and never completes the upgrade —
 * a Portainer behind a proxy that answers TCP and nothing else. `ws` emits
 * neither 'open' nor 'error' for that.
 */
let mockSocketStalls = false;
/** When set, the socket fails the connection rather than opening it. */
let mockSocketFails = false;
/** What the shell says in the same read as the upgrade, before anyone listens. */
let mockFirstFrame: string | undefined;

jest.mock('ws', () => ({
  WebSocket: class {
    constructor(url: string, options: Record<string, unknown>) {
      this.record = { url, options, terminated: false };
      mockSockets.push(this.record);
      // The real socket opens on the next turn, so the await in connectWithWs
      // is a real one.
      if (mockSocketFails) {
        setImmediate(() => this.handlers.get('error')?.(new Error('certificate has expired')));
      } else if (!mockSocketStalls) {
        setImmediate(() => {
          this.handlers.get('open')?.();
          if (!this.paused) this.speak();
        });
      }
    }
    private readonly record: { url: string; options: Record<string, unknown>; terminated: boolean };
    private readonly handlers = new Map<string, (arg?: unknown) => void>();
    once(event: string, listener: (arg?: unknown) => void): this {
      this.handlers.set(event, listener);
      return this;
    }
    on(event: string, listener: (arg?: unknown) => void): this {
      return this.once(event, listener);
    }
    private paused = false;
    pause(): void {
      this.paused = true;
    }
    resume(): void {
      this.paused = false;
      this.speak();
    }
    private speak(): void {
      if (mockFirstFrame !== undefined) this.handlers.get('message')?.(mockFirstFrame);
      mockFirstFrame = undefined;
    }
    send(): void {}
    close(): void {}
    terminate(): void {
      this.record.terminated = true;
    }
  },
}));

/** Either end of a relay, driven by the test. */
class FakeSocket implements RelaySocket {
  sent: (string | Uint8Array)[] = [];
  closed: { code?: number; reason?: string } | undefined;
  private readonly listeners = new Map<string, ((...args: never[]) => void)[]>();

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed ??= { code, reason };
  }
  on(event: string, listener: (...args: never[]) => void): this {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    const listeners = this.listeners.get(event) ?? [];
    // Node's EventEmitter throws an 'error' that nobody is listening for, and
    // `ws` sockets are EventEmitters — so a test that emits one without this
    // cannot tell whether the plugin attached its handler in time.
    if (event === 'error' && listeners.length === 0) {
      throw args[0] instanceof Error ? args[0] : new Error(String(args[0]));
    }
    for (const listener of listeners) {
      (listener as (...values: unknown[]) => void)(...args);
    }
  }
}

/** The endpoint `registerWebSocket` would have returned. */
class FakeEndpoint implements ConsoleEndpoint {
  connection: ((socket: RelaySocket, request: { url?: string }) => void) | undefined;
  closed = false;
  private errorListener: ((error: Error) => void) | undefined;

  on(event: 'connection' | 'error', listener: never): this {
    if (event === 'connection') {
      this.connection = listener;
    } else {
      this.errorListener = listener;
    }
    return this;
  }

  close(): void {
    this.closed = true;
  }

  fail(error: Error): void {
    this.errorListener?.(error);
  }
}

describe('ticketOf', () => {
  it('reads the ticket out of the upgrade URL', () => {
    expect(ticketOf('/plugins/signalk-portainer/console?ticket=abc123')).toBe('abc123');
  });

  it('finds nothing where there is nothing', () => {
    expect(ticketOf(undefined)).toBeUndefined();
    expect(ticketOf('/plugins/signalk-portainer/console')).toBeUndefined();
    expect(ticketOf('/plugins/signalk-portainer/console?ticket=')).toBeUndefined();
    expect(ticketOf('/plugins/signalk-portainer/console?other=abc')).toBeUndefined();
  });
});

describe('openConsole', () => {
  const setup = (
    overrides: {
      connect?: (target: unknown) => RelaySocket | Promise<RelaySocket>;
      limits?: StreamLimiter;
      registry?: () => InstanceRegistry | undefined;
      /** Leaves `connect` unset, so the real `ws` client is used. */
      realConnect?: true;
      connectTimeoutMs?: number;
    } = {},
  ) => {
    const endpoint = new FakeEndpoint();
    const tickets = new ExecTickets();
    const sessions = new ConsoleSessions();
    const upstream = new FakeSocket();
    const lines: string[] = [];
    const registry = {
      defaultName: 'boat',
      get: () => ({
        execSocket: () =>
          Promise.resolve({
            url: 'wss://boat.test:9443/api/websocket/exec?endpointId=1&id=exec-1',
            headers: { 'x-api-key': 'ptr_secret' },
            tls: { ca: 'a private CA', rejectUnauthorized: false },
          }),
      }),
    } as unknown as InstanceRegistry;

    const server = openConsole({
      register: () => endpoint,
      tickets,
      sessions,
      registry: overrides.registry ?? (() => registry),
      log: (message) => lines.push(message),
      idleMs: 0,
      ...(overrides.connectTimeoutMs === undefined
        ? {}
        : { connectTimeoutMs: overrides.connectTimeoutMs }),
      ...(overrides.limits ? { limits: overrides.limits } : {}),
      ...(overrides.realConnect ? {} : { connect: overrides.connect ?? (() => upstream) }),
    });

    /** Connects a browser holding a ticket for this container. */
    const connect = async (ticket?: string): Promise<FakeSocket> => {
      const browser = new FakeSocket();
      endpoint.connection?.(browser, { url: `/console?ticket=${ticket ?? ''}` });
      // The handler is async; let it finish before asserting.
      await new Promise((resolve) => setImmediate(resolve));
      return browser;
    };

    return { endpoint, tickets, sessions, upstream, lines, server, connect };
  };

  const grant = {
    instance: 'boat',
    execId: 'exec-1',
    containerId: 'c1f0e2a3b4c5d6e7',
    session: 'session-1',
  };

  it('joins the two sockets once a ticket is redeemed', async () => {
    const { tickets, upstream, connect } = setup();
    const browser = await connect(tickets.mint(grant));

    browser.emit('message', 'whoami\n');

    expect(browser.closed).toBeUndefined();
    expect(upstream.sent).toEqual(['whoami\n']);
  });

  it('holds what was typed before the shell existed, and no more than that', async () => {
    // The 101 is written before the handler runs, so the terminal is focused
    // and accepting keystrokes while Portainer is still being asked for the
    // socket. They are kept — but one message that is larger than the whole
    // backlog allowance is a way to spend the server's memory on a socket
    // that has not been authorised yet, so it is measured before it is kept.
    const { endpoint, tickets, upstream } = setup();
    const browser = new FakeSocket();
    endpoint.connection?.(browser, { url: `/console?ticket=${tickets.mint(grant)}` });

    browser.emit('message', 'ls\n');
    browser.emit('message', 'x'.repeat(64 * 1024 + 1));
    browser.emit('message', 'pwd\n');
    await new Promise((resolve) => setImmediate(resolve));

    expect(upstream.sent).toEqual(['ls\n', 'pwd\n']);
  });

  it('holds binary keystrokes in every shape ws delivers them', async () => {
    // Terminal traffic is bytes, and what is typed before the shell exists is
    // measured against the backlog allowance and then replayed. Both of those
    // have to understand a Uint8Array, an ArrayBuffer and the array of pieces
    // ws hands over for a fragmented message, or a paste arriving as binary is
    // silently dropped on its way to a shell that had not opened yet.
    const { endpoint, tickets, upstream } = setup();
    const browser = new FakeSocket();
    endpoint.connection?.(browser, { url: `/console?ticket=${tickets.mint(grant)}` });

    browser.emit('message', new Uint8Array([0x6c, 0x73]));
    browser.emit('message', new Uint8Array([0x20]).buffer);
    browser.emit('message', [new Uint8Array([0x2d]), new Uint8Array([0x6c])]);
    browser.emit('message', 7);
    await new Promise((resolve) => setImmediate(resolve));

    expect(
      upstream.sent
        .map((part) => (typeof part === 'string' ? part : Buffer.from(part).toString()))
        .join(''),
    ).toBe('ls -l7');
  });

  it('refuses a socket with no ticket', async () => {
    // The cookie rides along on an upgrade and CORS does not stop one, so the
    // ticket is the only thing that authorises this.
    const { connect, upstream } = setup();

    const browser = await connect();
    // Typed at the refused socket: without a message to forward, an upstream
    // that saw nothing proves only that nothing was said.
    browser.emit('message', 'ls\n');
    await new Promise((resolve) => setImmediate(resolve));

    expect(browser.closed?.code).toBe(RELAY_CLOSE.unauthorized);
    expect(upstream.sent).toHaveLength(0);
  });

  it('reports a console Portainer refused outright', async () => {
    // A private CA that has expired, a proxy rejecting the upgrade: the socket
    // errors rather than stalling, and the permit and session have to come
    // back on that path as much as on the timeout.
    mockSocketFails = true;
    const limits = new StreamLimiter({ total: 1, perTarget: 1 });
    try {
      const { tickets, connect, sessions, lines } = setup({ realConnect: true, limits });

      const browser = await connect(tickets.mint(grant));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(browser.closed?.code).toBe(RELAY_CLOSE.upstream);
      expect(limits.openCount).toBe(0);
      expect(sessions.size).toBe(0);
      expect(lines.join('\n')).toContain('certificate has expired');
    } finally {
      mockSocketFails = false;
    }
  });

  it('does not start a shell for a plugin that is already stopping', async () => {
    // The ticket is valid and the browser is connected, but Signal K is on its
    // way down: starting a process in the container now leaves one behind.
    const limits = new StreamLimiter({ total: 1, perTarget: 1 });
    const { tickets, sessions, endpoint, server, upstream } = setup({ limits });
    server.close();

    const browser = new FakeSocket();
    endpoint.connection?.(browser, { url: `/console?ticket=${tickets.mint(grant)}` });
    await new Promise((resolve) => setImmediate(resolve));

    expect(browser.closed?.code).toBe(RELAY_CLOSE.refused);
    expect(browser.closed?.reason).toBe('the console is no longer available');
    // Nothing was asked of Portainer, and neither the permit nor the session
    // was left behind: this path returns before the relay exists, so nothing
    // else ever gives them back.
    expect(upstream.sent).toHaveLength(0);
    expect(sessions.size).toBe(0);
    expect(limits.openCount).toBe(0);
  });

  it('refuses a ticket that was already used', async () => {
    const { tickets, connect } = setup();
    const ticket = tickets.mint(grant);
    await connect(ticket);

    const second = await connect(ticket);

    expect(second.closed?.code).toBe(RELAY_CLOSE.unauthorized);
  });

  it('refuses a ticket nobody minted', async () => {
    const { connect } = setup();

    const browser = await connect('ticket-guessed');

    expect(browser.closed?.code).toBe(RELAY_CLOSE.unauthorized);
  });

  it('refuses once too many shells are open', async () => {
    const limits = new StreamLimiter({ total: 1, perTarget: 1 });
    const { tickets, connect } = setup({ limits });
    await connect(tickets.mint(grant));

    const second = await connect(tickets.mint(grant));

    expect(second.closed?.code).toBe(RELAY_CLOSE.refused);
  });

  it('frees the slot when a shell ends', async () => {
    const limits = new StreamLimiter({ total: 1, perTarget: 1 });
    const { tickets, connect } = setup({ limits });
    const first = await connect(tickets.mint(grant));

    first.emit('close');
    const second = await connect(tickets.mint(grant));

    expect(second.closed).toBeUndefined();
    expect(limits.openCount).toBe(1);
  });

  it('says so when Portainer cannot be reached', async () => {
    const { tickets, connect, lines } = setup({
      connect: () => Promise.reject(new Error('connect ECONNREFUSED')),
    });

    const browser = await connect(tickets.mint(grant));

    expect(browser.closed?.code).toBe(RELAY_CLOSE.upstream);
    expect(lines.join('\n')).toContain('ECONNREFUSED');
  });

  it('refuses a socket that arrives before the plugin has a registry', async () => {
    const { tickets, connect } = setup({ registry: () => undefined });

    const browser = await connect(tickets.mint(grant));

    expect(browser.closed?.code).toBe(RELAY_CLOSE.refused);
  });

  it('ends every open shell when the plugin stops', async () => {
    const { tickets, connect, upstream, server, endpoint } = setup();
    const browser = await connect(tickets.mint(grant));

    server.close();

    // The endpoint closing terminates the browser sockets; the socket to
    // Portainer is only closed because the relay was ended first.
    expect(upstream.closed).toBeDefined();
    expect(browser.closed).toBeDefined();
    expect(endpoint.closed).toBe(true);
  });

  it('does not build a relay for a connection that finished arriving after shutdown', async () => {
    // Accepting is asynchronous — a ticket, then Portainer — and the plugin can
    // stop in the middle of it. A relay built afterwards is one nothing is left
    // to end, and the shell in the container outlives the plugin.
    let arrive!: (socket: RelaySocket) => void;
    const pending = new Promise<RelaySocket>((resolve) => {
      arrive = resolve;
    });
    const upstream = new FakeSocket();
    const limits = new StreamLimiter({ total: 1, perTarget: 1 });
    const { tickets, connect, server } = setup({ connect: () => pending, limits });

    const browser = await connect(tickets.mint(grant));
    server.close();
    arrive(upstream);
    await new Promise((resolve) => setImmediate(resolve));

    expect(upstream.closed).toBeDefined();
    expect(browser.closed?.code).toBe(RELAY_CLOSE.refused);
    // And the slot it took is given back, rather than held by a shell that
    // never opened.
    expect(limits.openCount).toBe(0);
  });

  it('does not build a relay for a browser that gave up while Portainer answered', async () => {
    let arrive!: (socket: RelaySocket) => void;
    const pending = new Promise<RelaySocket>((resolve) => {
      arrive = resolve;
    });
    const upstream = new FakeSocket();
    const limits = new StreamLimiter({ total: 1, perTarget: 1 });
    const { tickets, connect } = setup({ connect: () => pending, limits });

    const browser = await connect(tickets.mint(grant));
    browser.emit('close');
    arrive(upstream);
    await new Promise((resolve) => setImmediate(resolve));

    expect(upstream.closed).toBeDefined();
    expect(limits.openCount).toBe(0);
  });

  it('shows the prompt that arrived together with the upgrade', async () => {
    // One read can hold both the 101 and the shell's first bytes. Nothing was
    // listening yet, so the terminal stayed blank until Enter was pressed.
    mockFirstFrame = '/ # ';
    const { tickets, connect } = setup({ realConnect: true });
    const browser = await connect(tickets.mint(grant));
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(browser.sent).toEqual(['/ # ']);
  });

  it('carries the TLS settings as far as the socket it opens', async () => {
    // A Portainer behind a private CA answers every REST call and refuses the
    // console, which is a baffling thing to debug. This drives the real `ws`
    // client rather than an injected one, because that is where the settings
    // were being dropped.
    mockSockets.length = 0;
    const { tickets, connect } = setup({ realConnect: true });

    await connect(tickets.mint(grant));
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockSockets).toHaveLength(1);
    expect(mockSockets[0]?.url).toContain('/api/websocket/exec?endpointId=1&id=exec-1');
    expect(mockSockets[0]?.options).toEqual({
      headers: { 'x-api-key': 'ptr_secret' },
      ca: 'a private CA',
      rejectUnauthorized: false,
    });
  });

  it('leaves the TLS settings out when there are none to pass', async () => {
    // An http Portainer, or one with a publicly trusted certificate: `ws` must
    // be left to its own defaults rather than handed undefined ones.
    mockSockets.length = 0;
    const registry = {
      defaultName: 'boat',
      get: () => ({
        execSocket: () =>
          Promise.resolve({
            url: 'ws://boat.test:9000/api/websocket/exec?endpointId=1&id=exec-1',
            headers: { 'x-api-key': 'ptr_secret' },
          }),
      }),
    } as unknown as InstanceRegistry;
    const { tickets, connect } = setup({ realConnect: true, registry: () => registry });

    await connect(tickets.mint(grant));
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockSockets[0]?.options).toEqual({ headers: { 'x-api-key': 'ptr_secret' } });
  });

  it('records the open shell so its terminal can be resized', async () => {
    const { tickets, sessions, connect } = setup();

    await connect(tickets.mint(grant));

    expect(sessions.get('session-1')).toEqual({
      instance: 'boat',
      execId: 'exec-1',
      containerId: 'c1f0e2a3b4c5d6e7',
    });
  });

  it('forgets the shell once it ends', async () => {
    // A resize against a shell that has gone would reach a stranger's exec
    // instance if the id were ever reused, and is meaningless either way.
    const { tickets, sessions, connect } = setup();
    const browser = await connect(tickets.mint(grant));

    browser.emit('close');

    expect(sessions.get('session-1')).toBeUndefined();
  });

  it('records nothing for a shell that was never relayed', async () => {
    const { tickets, sessions, connect } = setup({
      connect: () => Promise.reject(new Error('connect ECONNREFUSED')),
    });

    await connect(tickets.mint(grant));

    expect(sessions.size).toBe(0);
  });

  it('records the shell before Portainer has answered', async () => {
    // `ws` writes the 101 response before it fires 'connection', so the
    // browser's onopen — and the resize it sends immediately after — arrive
    // while this is still waiting for the upstream handshake. A session
    // recorded only afterwards made that first resize a 404, and the shell
    // stayed at Docker's 80x24 for the rest of its life.
    let arrive!: (socket: RelaySocket) => void;
    const pending = new Promise<RelaySocket>((resolve) => {
      arrive = resolve;
    });
    const { tickets, sessions, connect } = setup({ connect: () => pending });

    await connect(tickets.mint(grant));

    expect(sessions.get('session-1')).toEqual({
      instance: 'boat',
      execId: 'exec-1',
      containerId: 'c1f0e2a3b4c5d6e7',
    });
    arrive(new FakeSocket());
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('forgets the shell again when the console never opens', async () => {
    // The session is recorded before the awaits, so every path that does not
    // reach the relay has to take it back out: a resize would otherwise reach
    // an exec instance that never started.
    let arrive!: (socket: RelaySocket) => void;
    const pending = new Promise<RelaySocket>((resolve) => {
      arrive = resolve;
    });
    const { tickets, sessions, connect, server } = setup({ connect: () => pending });

    await connect(tickets.mint(grant));
    server.close();
    arrive(new FakeSocket());
    await new Promise((resolve) => setImmediate(resolve));

    expect(sessions.size).toBe(0);
  });

  it('gives up on a Portainer that never completes the handshake', async () => {
    // A socket that connects and never upgrades emits neither 'open' nor
    // 'error', so the await held a console permit that only an error would
    // have released — three of those and the console is refused until Signal K
    // restarts.
    mockSockets.length = 0;
    mockSocketStalls = true;
    const limits = new StreamLimiter({ total: 1, perTarget: 1 });
    try {
      const { tickets, connect, sessions } = setup({
        realConnect: true,
        connectTimeoutMs: 20,
        limits,
      });

      const browser = await connect(tickets.mint(grant));
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(browser.closed?.code).toBe(RELAY_CLOSE.upstream);
      // The socket is torn down rather than left connected to Portainer, and
      // the permit is back.
      expect(mockSockets[0]?.terminated).toBe(true);
      expect(limits.openCount).toBe(0);
      expect(sessions.size).toBe(0);
    } finally {
      mockSocketStalls = false;
    }
  });

  it('treats a browser that errors while Portainer answers as gone', async () => {
    // The browser socket has no 'error' listener until relay() attaches one,
    // and on four paths it never reaches relay at all.
    let arrive!: (socket: RelaySocket) => void;
    const pending = new Promise<RelaySocket>((resolve) => {
      arrive = resolve;
    });
    const upstream = new FakeSocket();
    const limits = new StreamLimiter({ total: 1, perTarget: 1 });
    const { tickets, connect, sessions } = setup({ connect: () => pending, limits });

    const browser = await connect(tickets.mint(grant));
    expect(() => browser.emit('error', new Error('the socket failed'))).not.toThrow();
    arrive(upstream);
    await new Promise((resolve) => setImmediate(resolve));

    expect(upstream.closed).toBeDefined();
    expect(limits.openCount).toBe(0);
    expect(sessions.size).toBe(0);
  });

  it('logs a connection that failed outside its own try, rather than rejecting', async () => {
    // An unhandled rejection ends the whole Signal K process, not just the
    // console.
    const { tickets, connect, lines } = setup({
      registry: () => {
        throw new Error('registry exploded');
      },
    });

    await connect(tickets.mint(grant));

    expect(lines.join('\n')).toContain('registry exploded');
  });

  it('logs an endpoint error rather than throwing out of it', () => {
    const { endpoint, lines } = setup();

    endpoint.fail(new Error('listener exploded'));

    expect(lines.join('\n')).toContain('listener exploded');
  });
});
