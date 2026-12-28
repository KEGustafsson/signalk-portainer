/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import AppPanel from '../../src/webapp/AppPanel';
import { asResponse } from './mocks';

/**
 * Where an answer goes when it comes back late: to a row that is still busy, a
 * dialog since closed, or a Portainer the operator has left. Every one of these
 * was once shown on, or acted on, something it was not about.
 */

const answer = (body: unknown, status = 200): Response =>
  asResponse({ ok: status < 400, status, json: () => Promise.resolve(body) });

/** A request held open until the test answers it. */
const held = () => {
  let settle!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => (settle = resolve));
  return {
    promise,
    settle: async (body: unknown, status?: number): Promise<void> => {
      settle(answer(body, status));
      await settled();
    },
  };
};

/** Lets every pending promise and the renders they cause go through. */
const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await act(() => Promise.resolve());
};

const stack = (Id: number, Name: string, Status = 2) => ({
  Id,
  Name,
  Type: 2,
  EndpointId: 1,
  Status,
});

const READS: Record<string, unknown> = {
  '/instances': {
    instances: [
      { name: 'boat', isDefault: true },
      { name: 'shore', isDefault: false },
    ],
  },
  '/control': { allowPutControl: true, allowDestructive: true, self: {} },
  '/capabilities': { capabilities: { swarm: false } },
  '/environments': {
    selected: 1,
    environments: [
      { id: 1, name: 'pi', type: 1, health: 'up', isSelected: true },
      { id: 2, name: 'nas', type: 2, health: 'up', isSelected: false },
    ],
  },
  '/stacks': { stacks: [stack(3, 'alpha'), stack(4, 'beta'), stack(5, 'gamma', 1)] },
  '/images': {
    images: [
      { Id: 'sha256:aaaaaaaaaaaa', RepoTags: ['one:1'], Created: 1, Size: 5 },
      { Id: 'sha256:bbbbbbbbbbbb', RepoTags: ['two:2'], Created: 1, Size: 5 },
    ],
  },
  '/containers': { containers: [] },
};

/** The panel over a facade whose answers a test can take over, one by one. */
const openPanel = async (
  tab: string,
  own: (
    call: string,
    path: string,
    signal?: AbortSignal | null,
  ) => Promise<Response> | undefined = () => undefined,
): Promise<string[]> => {
  const calls: string[] = [];
  global.fetch = jest.fn((input: string, init?: RequestInit) => {
    const url = input.replace('/plugins/signalk-portainer/api', '');
    const path = url.split('?')[0]!;
    const call = `${init?.method ?? 'GET'} ${url}`;
    calls.push(call);
    return own(call, path, init?.signal) ?? Promise.resolve(answer(READS[path] ?? {}));
  }) as unknown as typeof fetch;
  render(<AppPanel />);
  fireEvent.click(await screen.findByRole('tab', { name: tab }));
  await settled();
  return calls;
};

const button = (row: string, name: string) =>
  within(screen.getByRole('group', { name: `Actions for ${row}` })).getByRole('button', { name });
const press = async (name: string): Promise<void> => {
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name }));
  await settled();
};
const choose = async (instance: string): Promise<void> => {
  fireEvent.change(screen.getByLabelText('Instance'), { target: { value: instance } });
  await settled();
};

describe('an answer that comes back after another change was started', () => {
  it('leaves the other stack’s buttons busy', async () => {
    const waiting: Record<string, ReturnType<typeof held>> = {};
    const calls = await openPanel('Stacks', (call, path) =>
      call.startsWith('POST') ? (waiting[path] = held()).promise : undefined,
    );
    fireEvent.click(button('alpha', 'Start'));
    fireEvent.click(button('beta', 'Start'));
    await settled();

    await waiting['/stacks/3/start']?.settle({ ok: true });

    expect(button('alpha', 'Start')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(button('beta', 'Start'));
    expect(calls.filter((call) => call.includes('/stacks/4/start'))).toHaveLength(1);
  });

  it.each([
    ['Stacks', 'alpha', 'beta'],
    ['Images', 'one:1', 'two:2'],
  ])('leaves another row’s confirmation open (%s)', async (tab, first, second) => {
    const deletion = held();
    await openPanel(tab, (call) => (call.startsWith('DELETE') ? deletion.promise : undefined));
    fireEvent.click(button(first, 'Delete'));
    await press('Delete');
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(button(second, 'Delete'));

    await deletion.settle({ ok: true });

    // Closed, it would have looked done, and nothing had been sent for it.
    expect(screen.getByRole('dialog', { name: `Delete ${second}?` })).toBeInTheDocument();
  });

  it('is not reported inside the editor of another stack', async () => {
    const start = held();
    await openPanel('Stacks', (call) => (call.startsWith('POST') ? start.promise : undefined));
    fireEvent.click(button('beta', 'Start'));
    fireEvent.click(button('gamma', 'Edit'));
    await settled();
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();

    await start.settle({ error: 'beta would not start' }, 500);

    expect(within(screen.getByRole('dialog')).queryByText('beta would not start')).toBeNull();
    expect(screen.getByText('beta would not start')).toBeInTheDocument();
  });
});

describe('a refusal', () => {
  it.each([
    ['Images', 'one:1', 'Delete'],
    ['Stacks', 'gamma', 'Stop'],
  ])('closes the confirmation, so that it can be read (%s)', async (tab, row, action) => {
    await openPanel(tab, (call) =>
      /^(DELETE|POST)/.test(call) ? Promise.resolve(answer({ error: 'in use' }, 409)) : undefined,
    );
    fireEvent.click(button(row, action));
    await press(action);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('in use');
  });

  it('is told on the page when the dialog that asked has been closed', async () => {
    const pull = held();
    await openPanel('Images', (call) => (call.startsWith('POST') ? pull.promise : undefined));
    fireEvent.click(screen.getByRole('button', { name: 'Fetch image' }));
    fireEvent.change(screen.getByLabelText('Image'), { target: { value: 'nope:1' } });
    await press('Fetch');
    await press('Close');

    await pull.settle({ error: 'manifest unknown' }, 404);

    expect(screen.getByRole('alert')).toHaveTextContent('manifest unknown');
  });
});

describe('leaving a Portainer', () => {
  const onShore =
    (reply: (signal?: AbortSignal | null) => Promise<Response>) =>
    (call: string, _path: string, signal?: AbortSignal | null) =>
      call.includes('instance=shore') && !call.includes('/control') ? reply(signal) : undefined;

  it('takes its rows along, rather than aiming their buttons at the next one', async () => {
    // Stack ids are small numbers: the one pressed here exists on both.
    await openPanel(
      'Stacks',
      // Never answers, but does let itself be called off: it was the read that
      // was, reporting itself finished, that brought the old rows back.
      onShore(
        (signal) =>
          new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
          }),
      ),
    );
    expect(screen.getByText('alpha')).toBeInTheDocument();

    await choose('shore');

    expect(screen.queryByText('alpha')).toBeNull();
    expect(screen.getByText('Loading…')).toBeInTheDocument();
  });

  it('does not offer its environments for the next one, which is down', async () => {
    await openPanel(
      'Environments',
      onShore(() => Promise.resolve(answer({ error: 'shore is down' }, 502))),
    );

    await choose('shore');

    expect(screen.queryByText('Choose an environment to continue')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Select nas' })).toBeNull();
    expect(screen.getByText('shore is down')).toBeInTheDocument();
  });

  it('does not stay locked by a switch that was still going on there', async () => {
    const change = held();
    await openPanel('Environments', (call) =>
      call.startsWith('PUT') ? change.promise : undefined,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Select nas' }));
    await settled();
    expect(screen.getByText('Switching environment…')).toBeInTheDocument();

    await choose('shore');
    await change.settle({ selected: 2 });

    expect(screen.queryByText('Switching environment…')).toBeNull();
    expect(screen.getByRole('table')).toBeInTheDocument();
  });
});

it('follows an environment switch made from another browser', async () => {
  // The rows were the new environment's and the heading still the old one's, for
  // as long as the panel stayed off the Environments tab.
  let theirs = 1;
  await openPanel('Containers', (_call, path) => {
    if (path === '/control') {
      const control = READS['/control'] as object;
      return Promise.resolve(answer({ ...control, environment: { id: theirs } }));
    }
    if (path === '/environments') {
      const listed = READS['/environments'] as object;
      return Promise.resolve(answer({ ...listed, selected: theirs }));
    }
    return undefined;
  });
  expect(screen.getByText('pi')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'Stacks' }));
  await settled();
  fireEvent.click(screen.getByRole('button', { name: 'New stack' }));

  theirs = 2;
  fireEvent(document, new Event('visibilitychange'));
  await settled();

  expect(screen.getByText('nas')).toBeInTheDocument();
  expect(screen.queryByText('pi')).toBeNull();
  // What was open belonged to the last one. It does not go without a word.
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('switched from somewhere else');
});

it('reads Signal K’s own refusal as the session having expired', async () => {
  // It answers a request for JSON with JSON, in words about permission.
  await openPanel('Containers', (_call, path) =>
    path === '/containers'
      ? Promise.resolve(answer({ error: 'Permission Denied' }, 401))
      : undefined,
  );

  expect(screen.getByRole('alert')).toHaveTextContent('session has expired');
});
