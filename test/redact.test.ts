import { redactText, redactValue } from '../src/redact';

describe('redactText', () => {
  it('removes Portainer API tokens', () => {
    expect(redactText('using ptr_AbC123-_= now')).toBe('using [redacted] now');
  });

  it('removes JWTs', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.sIgNaTuRe';
    expect(redactText(`Bearer ${jwt}`)).toBe('Bearer [redacted]');
  });

  it('leaves ordinary text alone', () => {
    expect(redactText('container ais-logger exited')).toBe('container ais-logger exited');
  });
});

describe('redactValue', () => {
  it('masks secret-looking keys at any depth', () => {
    const input = {
      name: 'local',
      auth: { apiKey: 'ptr_secret', username: 'admin', password: 'hunter2' },
      nested: [{ token: 'abc' }],
    };
    expect(redactValue(input)).toEqual({
      name: 'local',
      auth: { apiKey: '[redacted]', username: 'admin', password: '[redacted]' },
      nested: [{ token: '[redacted]' }],
    });
  });

  it('keeps empty and absent secrets distinguishable from set ones', () => {
    expect(redactValue({ apiKey: '', password: null })).toEqual({ apiKey: '', password: null });
  });

  it('still scrubs credentials that appear inside ordinary string values', () => {
    expect(redactValue({ error: 'rejected ptr_abc123' })).toEqual({ error: 'rejected [redacted]' });
  });

  it('takes the credentials out of a URL, whichever form they are in', () => {
    // A git repository address carries these as often as not, and a transport
    // failure quotes the address back at the operator in its hint. The
    // token-only form — no colon, no password — is what a forge hands out,
    // and there the whole userinfo is the secret rather than half of it.
    expect(
      redactValue({
        url: 'https://deploy:s3cr3t@git.example/boat.git',
        repository: 'https://ghp_AAAABBBBCCCC@git.example/boat.git',
        plain: 'https://git.example/boat.git',
        userless: 'redis://:s3cr3t@cache:6379',
        at: 'https://deploy:p@ss@git.example/boat.git',
      }),
    ).toEqual({
      url: 'https://deploy:[redacted]@git.example/boat.git',
      repository: 'https://[redacted]@git.example/boat.git',
      plain: 'https://git.example/boat.git',
      userless: 'redis://:[redacted]@cache:6379',
      at: 'https://deploy:[redacted]@git.example/boat.git',
    });
  });

  it('takes a long line a container made up in its stride', () => {
    // Every word of these is a place a match could start, and each was followed
    // to the end of the line: a hundred kilobytes held the whole server for
    // seconds.
    const startedAt = performance.now();
    redactText('a-'.repeat(50_000));
    redactText('eyJ-'.repeat(25_000));
    redactText(`${'eyJ-'.repeat(25_000)}.${'eyJ-'.repeat(25_000)}`);
    redactText('://a:'.repeat(20_000));
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it('masks a JWT however long its header is, and wherever in a word it starts', () => {
    const jwt = `eyJ${'a'.repeat(5_000)}.eyJ${'b'.repeat(5_000)}.sig`;
    expect(redactText(`token-${jwt} ok`)).toBe('token-[redacted] ok');
    expect(redactText(`a.${jwt}`)).toBe('a.[redacted]');
    // Dotted words are not tokens.
    expect(redactText('eyJust.a.name some.dotted.word')).toBe('[redacted] some.dotted.word');
    expect(redactText('www.example.com')).toBe('www.example.com');
  });

  it('matches secret keys regardless of separators or casing', () => {
    expect(
      redactValue({
        api_key: 'a',
        'api-key': 'b',
        'X-API-Key': 'c',
        accessToken: 'd',
        refresh_token: 'e',
        Cookie: 'f',
        secret: 'g',
      }),
    ).toEqual({
      api_key: '[redacted]',
      'api-key': '[redacted]',
      'X-API-Key': '[redacted]',
      accessToken: '[redacted]',
      refresh_token: '[redacted]',
      Cookie: '[redacted]',
      secret: '[redacted]',
    });
  });

  it('leaves a CA certificate readable — it is public material', () => {
    expect(redactValue({ ca: 'PEM', servername: 'boatpi' })).toEqual({
      ca: 'PEM',
      servername: 'boatpi',
    });
  });

  it('preserves non-plain objects instead of reducing them to {}', () => {
    const date = new Date('2026-01-01T00:00:00Z');
    const error = new Error('boom');
    const buffer = Buffer.from('hi');
    const result = redactValue({ date, error, buffer, set: new Set([1]) });

    expect(result.date).toBe(date);
    expect(result.error).toBe(error);
    expect(result.buffer).toBe(buffer);
    expect(result.set).toBeInstanceOf(Set);
  });

  it('breaks cycles instead of recursing forever', () => {
    const node: Record<string, unknown> = { name: 'local' };
    node.self = node;

    expect(() => redactValue(node)).not.toThrow();
    expect((redactValue(node) as { self: unknown }).self).toBe('[circular]');
  });

  it('keeps one object referenced twice, which is not a cycle', () => {
    // Every facade response goes through here. A shared object — one container
    // listed under two keys, one environment on two instances — is repetition,
    // not recursion, and blanking the second sighting deletes real data from
    // the response the panel renders.
    const shared = { name: 'influxdb', state: 'running' };

    expect(redactValue({ a: shared, b: shared })).toEqual({
      a: { name: 'influxdb', state: 'running' },
      b: { name: 'influxdb', state: 'running' },
    });
  });

  it('keeps a row that appears twice in the same list', () => {
    const row = { id: 'abc' };

    expect(redactValue({ list: [row, row] })).toEqual({ list: [{ id: 'abc' }, { id: 'abc' }] });
  });

  it('still catches a cycle reached through a sibling branch', () => {
    // The narrower guard must not lose the case it exists for: the root is
    // reachable again from inside one of its own children.
    const root: Record<string, unknown> = { name: 'local' };
    root.children = [{ parent: root }];

    const result = redactValue(root) as { children: { parent: unknown }[] };
    expect(result.children[0]?.parent).toBe('[circular]');
  });
});
