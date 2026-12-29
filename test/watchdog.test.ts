import type { InstanceSnapshot } from '../src/deltas';
import type { DockerContainer } from '../src/types';
import { Watchdog } from '../src/watchdog';

const container = (overrides: Partial<DockerContainer> = {}): DockerContainer => ({
  Id: 'c1f0e2a3b4c5d6e7f8a9b0c1d2e3f4a5',
  Names: ['/ais-logger'],
  Image: 'ghcr.io/example/ais-logger:1.4',
  Created: 0,
  State: 'running',
  Status: 'Up 3 days',
  ...overrides,
});

const up = (containers: DockerContainer[] = [container()]): InstanceSnapshot => ({
  reachable: true,
  containers,
});

const down = (error = 'connect ECONNREFUSED'): InstanceSnapshot => ({
  reachable: false,
  containers: [],
  error,
});

/** Notifications as path → state, which is what the assertions care about. */
const states = (
  notifications: { path: string; value: { state: string } }[],
): Record<string, string> =>
  Object.fromEntries(notifications.map((entry) => [entry.path, entry.value.state]));

describe('Watchdog', () => {
  const watching = () =>
    new Watchdog('system.docker', [{ instance: 'boat', container: 'ais-logger' }]);

  it('says nothing while the watched container is running', () => {
    const watchdog = watching();
    const first = watchdog.evaluate('boat', up());

    // The first poll establishes both states; nothing is in alarm.
    expect(states(first)).toEqual({
      'notifications.system.docker.boat.status': 'normal',
      'notifications.system.docker.boat.containers.ais_logger': 'normal',
    });
  });

  it('raises an alarm when the container is not running', () => {
    const watchdog = watching();
    watchdog.evaluate('boat', up());

    const notifications = watchdog.evaluate(
      'boat',
      up([container({ State: 'exited', Status: 'Exited (1) 2 minutes ago' })]),
    );

    const alarm = notifications.find((entry) => entry.path.endsWith('containers.ais_logger'));
    expect(alarm?.value.state).toBe('alarm');
    expect(alarm?.value.message).toContain('exited');
    // An alarm that does not ask for attention is not an alarm.
    expect(alarm?.value.method).toContain('sound');
  });

  it('clears the alarm when the container comes back', () => {
    const watchdog = watching();
    watchdog.evaluate('boat', up());
    watchdog.evaluate('boat', up([container({ State: 'exited' })]));

    const notifications = watchdog.evaluate('boat', up());

    const cleared = notifications.find((entry) => entry.path.endsWith('containers.ais_logger'));
    expect(cleared?.value.state).toBe('normal');
    expect(cleared?.value.method).toEqual([]);
  });

  it('raises the alarm once, not on every poll', () => {
    const watchdog = watching();
    watchdog.evaluate('boat', up());
    const raised = watchdog.evaluate('boat', up([container({ State: 'exited' })]));
    const again = watchdog.evaluate('boat', up([container({ State: 'exited' })]));

    expect(raised).not.toHaveLength(0);
    // Re-sending an unchanged alarm every 30s is noise; Signal K keeps the
    // last value for clients that connect later.
    expect(again).toHaveLength(0);
  });

  it('alarms when the watched container does not exist at all', () => {
    const watchdog = watching();
    const absent = up([container({ Names: ['/something-else'] })]);

    // Not on the first poll: `docker compose up` takes a service away and
    // puts it back, and alarming on that raises and clears an alarm every
    // interval for something nobody can act on.
    const first = watchdog.evaluate('boat', absent);
    expect(first.find((entry) => entry.path.endsWith('containers.ais_logger'))).toBeUndefined();

    const notifications = watchdog.evaluate('boat', absent);

    const alarm = notifications.find((entry) => entry.path.endsWith('containers.ais_logger'));
    expect(alarm?.value.state).toBe('alarm');
    expect(alarm?.value.message).toContain('does not exist');
  });

  it('says so when a container is running but failing its health check', () => {
    // The hung-but-alive case the watchdog exists for: Docker keeps the
    // container running, and only the status text says the healthcheck is
    // failing.
    const watchdog = watching();

    const notifications = watchdog.evaluate(
      'boat',
      up([
        container({
          Names: ['/ais-logger'],
          State: 'running',
          Status: 'Up 3 days (unhealthy)',
        }),
      ]),
    );

    const alarm = notifications.find((entry) => entry.path.endsWith('containers.ais_logger'));
    expect(alarm?.value.state).toBe('alarm');
    expect(alarm?.value.message).toContain('unhealthy');
  });

  it('does not sound the alarm for a container someone paused', () => {
    const watchdog = watching();

    const notifications = watchdog.evaluate(
      'boat',
      up([container({ Names: ['/ais-logger'], State: 'paused' })]),
    );

    const alarm = notifications.find((entry) => entry.path.endsWith('containers.ais_logger'));
    expect(alarm?.value.state).toBe('alarm');
    // Visual only: pausing is an operator's own action, and a chartplotter
    // sounding over it teaches the crew to mute the channel.
    expect(alarm?.value.method).toEqual(['visual']);
  });

  it('does not let an unreachable poll reset the count towards an alarm', () => {
    // The debounce exists to let a recreate finish, and an unreachable poll
    // in the middle only means more time has passed with the container still
    // gone. Clearing the count there would let a flapping link suppress the
    // alarm forever: unreachable, missing, unreachable, missing never reaches
    // two in a row, and the watchdog would go quiet exactly when it matters.
    const watchdog = watching();
    watchdog.evaluate('boat', up());

    const absent = up([container({ Id: 'other', Names: ['/influxdb'] })]);
    expect(
      watchdog.evaluate('boat', absent).find((e) => e.path.endsWith('containers.ais_logger')),
    ).toBeUndefined();
    watchdog.evaluate('boat', down());

    const alarm = watchdog
      .evaluate('boat', absent)
      .find((e) => e.path.endsWith('containers.ais_logger'));
    expect(alarm?.value.state).toBe('alarm');
    expect(alarm?.value.message).toContain('does not exist');
  });

  it('takes the sound back when an exited container is paused instead', () => {
    // Both states are alarms, so a watchdog that only remembered the state
    // published nothing for the change — and the chartplotter went on
    // sounding for a container the operator had since paused on purpose.
    const watchdog = watching();

    const exited = watchdog
      .evaluate('boat', up([container({ Names: ['/ais-logger'], State: 'exited' })]))
      .find((entry) => entry.path.endsWith('containers.ais_logger'));
    expect(exited?.value.method).toEqual(['visual', 'sound']);

    const paused = watchdog
      .evaluate('boat', up([container({ Names: ['/ais-logger'], State: 'paused' })]))
      .find((entry) => entry.path.endsWith('containers.ais_logger'));
    expect(paused?.value.state).toBe('alarm');
    expect(paused?.value.method).toEqual(['visual']);
    expect(paused?.value.message).toContain('paused');
  });

  it('says nothing a second time about a container that has not changed', () => {
    const watchdog = watching();
    const exited = up([container({ Names: ['/ais-logger'], State: 'exited' })]);

    expect(
      watchdog.evaluate('boat', exited).find((e) => e.path.endsWith('containers.ais_logger')),
    ).toBeDefined();
    expect(
      watchdog.evaluate('boat', exited).find((e) => e.path.endsWith('containers.ais_logger')),
    ).toBeUndefined();
  });

  it('gives a restarting container a poll to settle before alarming', () => {
    const watchdog = watching();
    const restarting = up([container({ Names: ['/ais-logger'], State: 'restarting' })]);

    expect(
      watchdog.evaluate('boat', restarting).find((e) => e.path.endsWith('containers.ais_logger')),
    ).toBeUndefined();
    expect(
      watchdog.evaluate('boat', restarting).find((e) => e.path.endsWith('containers.ais_logger'))
        ?.value.state,
    ).toBe('alarm');
  });

  describe('matching a configured watch to a container', () => {
    const matched = (wanted: string, target = container()) =>
      new Watchdog('system.docker', [{ instance: 'boat', container: wanted }])
        .evaluate('boat', up([target]))
        .find((entry) => entry.path.includes('containers.'));

    it('accepts the container name as written', () => {
      expect(matched('ais-logger')?.value.state).toBe('normal');
    });

    it('accepts the normalised path key', () => {
      expect(matched('ais_logger')?.value.state).toBe('normal');
    });

    it('accepts a compose service key', () => {
      const composed = container({
        Names: ['/signalk-influxdb-1'],
        Labels: {
          'com.docker.compose.project': 'signalk',
          'com.docker.compose.service': 'influxdb',
        },
      });
      expect(matched('signalk_influxdb', composed)?.value.state).toBe('normal');
    });

    it('accepts an id prefix', () => {
      expect(matched('c1f0e2a3b4c5')?.value.state).toBe('normal');
    });

    it('does not match a short string against an id by accident', () => {
      // 'c1f' would otherwise match the id prefix and silently watch the wrong
      // container — or the right one for the wrong reason. Nothing matches,
      // so this is the missing-container case, which takes a second poll.
      const watchdog = new Watchdog('system.docker', [{ instance: 'boat', container: 'c1f' }]);
      const snapshot = up([container({})]);
      watchdog.evaluate('boat', snapshot);
      const again = watchdog.evaluate('boat', snapshot);
      expect(again.find((entry) => entry.path.endsWith('containers.c1f'))?.value.state).toBe(
        'alarm',
      );
    });
  });

  describe('the path a watch publishes to', () => {
    // A watch written as an id prefix resolves to the container's own key while
    // it exists, and to the configured string while it does not. Those are two
    // different paths, and an alarm left on the abandoned one never clears.
    const byId = () =>
      new Watchdog('system.docker', [{ instance: 'boat', container: 'c1f0e2a3b4c5' }]);
    const composed = (state = 'running') =>
      container({
        State: state,
        Names: ['/signalk-ais-1'],
        Labels: {
          'com.docker.compose.project': 'signalk',
          'com.docker.compose.service': 'ais',
        },
      });

    it('keeps using the container key after the container disappears', () => {
      const watchdog = byId();
      watchdog.evaluate('boat', up([composed()]));

      // Two polls: a container that has vanished is given one to come back,
      // since a compose recreate looks exactly like this in between.
      watchdog.evaluate('boat', up([]));
      const notifications = watchdog.evaluate('boat', up([]));

      // The instance status was already normal, so only the container changes.
      expect(states(notifications)).toEqual({
        'notifications.system.docker.boat.containers.signalk_ais': 'alarm',
      });
    });

    it('clears the alarm on the same path when the container comes back', () => {
      const watchdog = byId();
      watchdog.evaluate('boat', up([composed()]));
      watchdog.evaluate('boat', up([]));
      watchdog.evaluate('boat', up([]));

      const notifications = watchdog.evaluate('boat', up([composed()]));

      // Not a new path with the old one left in alarm.
      expect(states(notifications)).toEqual({
        'notifications.system.docker.boat.containers.signalk_ais': 'normal',
      });
    });

    it('clears the path it abandons when the watch resolves to a key', () => {
      const watchdog = byId();
      // Never seen before: the configured string names the path.
      watchdog.evaluate('boat', up([]));

      const notifications = watchdog.evaluate('boat', up([composed('exited')]));

      // The old path is taken down as the new one is raised, rather than being
      // left holding an alarm nothing will ever clear.
      expect(states(notifications)).toEqual({
        'notifications.system.docker.boat.containers.c1f0e2a3b4c5': 'normal',
        'notifications.system.docker.boat.containers.signalk_ais': 'alarm',
      });
    });
  });

  describe('when the instance is unreachable', () => {
    it('says nothing on the first failed poll', () => {
      // A shore Portainer over a marina link drops a poll now and then.
      // Alarming on one would sound the chartplotter through the night, and an
      // operator woken by a false alarm learns to ignore the channel.
      const watchdog = watching();
      watchdog.evaluate('boat', up());

      expect(watchdog.evaluate('boat', down())).toEqual([]);
    });

    it('alarms on the instance once it stays unreachable, and says nothing about its containers', () => {
      const watchdog = watching();
      watchdog.evaluate('boat', up());
      watchdog.evaluate('boat', down());

      const notifications = watchdog.evaluate('boat', down());

      // A network blip must not turn into a screenful of alarms about
      // containers that are almost certainly running fine.
      expect(states(notifications)).toEqual({
        'notifications.system.docker.boat.status': 'alarm',
      });
    });

    it('forgets the failures as soon as it comes back', () => {
      const watchdog = watching();
      watchdog.evaluate('boat', down());
      watchdog.evaluate('boat', up());

      // One good poll resets the count, so the next blip starts over.
      expect(watchdog.evaluate('boat', down())).toEqual([]);
    });

    it('carries the reason, so the alarm is actionable', () => {
      const watchdog = watching();
      watchdog.evaluate('boat', down('certificate has expired'));
      const [alarm] = watchdog.evaluate('boat', down('certificate has expired'));

      expect(alarm?.value.message).toContain('certificate has expired');
    });

    it('clears the instance alarm when it comes back', () => {
      const watchdog = watching();
      watchdog.evaluate('boat', down());

      const notifications = watchdog.evaluate('boat', up());

      expect(states(notifications)['notifications.system.docker.boat.status']).toBe('normal');
    });
  });

  it('ignores watches configured for another instance', () => {
    const watchdog = new Watchdog('system.docker', [{ instance: 'shore', container: 'backup' }]);

    const notifications = watchdog.evaluate('boat', up());

    expect(Object.keys(states(notifications))).toEqual(['notifications.system.docker.boat.status']);
  });

  it('honours the configured path prefix', () => {
    const watchdog = new Watchdog('electrical.docker', [
      { instance: 'boat', container: 'ais-logger' },
    ]);

    const notifications = watchdog.evaluate('boat', up());

    expect(
      notifications.every((entry) => entry.path.startsWith('notifications.electrical.docker.')),
    ).toBe(true);
  });

  describe('clear', () => {
    it('clears alarms it raised, so a stopped plugin leaves none standing', () => {
      const watchdog = watching();
      watchdog.evaluate('boat', up([container({ State: 'exited' })]));

      const cleared = watchdog.clear();

      expect(cleared.map((entry) => entry.path)).toContain(
        'notifications.system.docker.boat.containers.ais_logger',
      );
      expect(cleared.every((entry) => entry.value.state === 'normal')).toBe(true);
      expect(cleared[0]?.value.message).toContain('no longer checking');
    });

    it('leaves paths alone that were never in alarm', () => {
      const watchdog = watching();
      watchdog.evaluate('boat', up());

      // Everything was normal, so there is nothing to take back.
      expect(watchdog.clear()).toEqual([]);
    });
  });

  describe('a read an event asked for, between polls', () => {
    const waiting = () => up([container({ State: 'created', Status: 'Created' })]);

    it('does not spend the grace a passing state is given', () => {
      // Any container's event reads the whole instance, so while compose brings
      // a stack up these arrive half a second apart. Two of them used to count
      // as two polls, and sounded an alarm for a container on its way up.
      const watchdog = watching();
      watchdog.evaluate('boat', up());
      watchdog.evaluate('boat', waiting(), true);
      expect(watchdog.evaluate('boat', waiting(), true)).toEqual([]);
      expect(watchdog.evaluate('boat', waiting())).toEqual([]);

      // It is a grace, not an exemption.
      expect(watchdog.evaluate('boat', waiting())[0]?.value.state).toBe('alarm');
    });

    it('still alarms at once for a container that is not on its way anywhere', () => {
      const watchdog = watching();
      watchdog.evaluate('boat', up());

      const raised = watchdog.evaluate('boat', up([container({ State: 'exited' })]), true);

      expect(raised[0]?.value.state).toBe('alarm');
    });
  });

  it('listens to the watch that can see the container, not the one with its old id', () => {
    // Recreated, the container has a new id. The watch still holding the old one
    // came first, kept their shared path and said the container did not exist —
    // and when it really did stop, said nothing.
    const watchdog = new Watchdog('system.docker', [
      { instance: 'boat', container: 'c1f0e2a3' },
      { instance: 'boat', container: 'ais-logger' },
    ]);
    const recreated = (State: string) => up([container({ Id: 'ffff0000ffff0000', State })]);
    watchdog.evaluate('boat', up());

    for (let poll = 0; poll < 3; poll += 1) {
      const said = watchdog.evaluate('boat', recreated('running'));
      expect(Object.values(states(said))).not.toContain('alarm');
    }
    const stopped = watchdog.evaluate('boat', recreated('exited'));
    expect(stopped.map((entry) => entry.value.message)).toEqual([
      'Container ais-logger is exited on boat',
    ]);
  });

  const labels = {
    'com.docker.compose.project': 'boat',
    'com.docker.compose.service': 'ais',
    'com.docker.compose.container-number': '1',
  };

  it('nor to the one whose container has been replaced and is still there', () => {
    const watchdog = new Watchdog('system.docker', [
      { instance: 'boat', container: 'c1f0e2a3' },
      { instance: 'boat', container: 'boat_ais' },
    ]);
    watchdog.evaluate('boat', up([container({ Labels: labels })]));

    const replaced = watchdog.evaluate(
      'boat',
      up([
        container({ Labels: labels, State: 'exited' }),
        container({ Labels: labels, Id: 'ffff0000ffff0000', Created: 1 }),
      ]),
    );

    expect(Object.values(states(replaced))).not.toContain('alarm');
  });

  it.each([
    ['boat_ais', '/boat-ais', '/boat-ais-1'],
    ['ais-logger', '/ais.logger', '/ais-logger'],
  ])('nor to the one it replaced, when that answers to %s too', (watch, before, now) => {
    const watchdog = new Watchdog('system.docker', [{ instance: 'boat', container: watch }]);

    const replaced = watchdog.evaluate(
      'boat',
      up([
        container({ Labels: labels, Names: [before], State: 'exited' }),
        container({ Labels: labels, Names: [now], Id: 'ffff0000ffff0000', Created: 1 }),
      ]),
    );

    expect(states(replaced)['notifications.system.docker.boat.containers.boat_ais']).toBe('normal');
  });

  const watchingAll = (...containers: string[]) =>
    new Watchdog(
      'system.docker',
      containers.map((name) => ({ instance: 'boat', container: name })),
    );

  it('gives a path one grace, whichever of its watches is speaking', () => {
    const watchdog = watchingAll('c1f0e2a3', 'ais-logger');
    watchdog.evaluate('boat', up());

    // The replacement is only the second one's to see, and gone it is neither's.
    const starting = up([container({ Id: 'ffff0000ffff0000', State: 'created' })]);
    expect(watchdog.evaluate('boat', starting)).toEqual([]);
    expect(Object.values(states(watchdog.evaluate('boat', up([]))))).toEqual(['alarm']);
  });

  it('leaves the alarm on a path one of its watches has moved off', () => {
    const watchdog = watchingAll('ais-logger', 'c1f0e2a3');
    watchdog.evaluate('boat', up());

    const renamed = watchdog.evaluate(
      'boat',
      up([
        container({ Id: 'ffff0000ffff0000', State: 'exited' }),
        container({ Names: ['/ais-old'] }),
      ]),
    );

    expect(states(renamed)).toEqual({
      'notifications.system.docker.boat.containers.ais_logger': 'alarm',
      'notifications.system.docker.boat.containers.ais_old': 'normal',
    });
  });

  it('raises one alarm for a container watched by name and by id', () => {
    const watchdog = watchingAll('ais-logger', 'c1f0e2a3');
    const exited = up([container({ State: 'exited' })]);
    watchdog.evaluate('boat', up());

    expect(watchdog.evaluate('boat', exited)).toHaveLength(1);
    expect(watchdog.evaluate('boat', exited)).toEqual([]);
  });
});
