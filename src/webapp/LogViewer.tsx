import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DockerContainer } from '../types';
import { ApiError, apiGet, apiUrl, asApiError, isAbort } from './api';
import { Check, Dialog } from './Dialog';
import { containerName, shortId } from './format';
import {
  DEFAULT_QUERY,
  SINCE_CHOICES,
  TAIL_CHOICES,
  appendLines,
  canFollow,
  downloadName,
  logPath,
  normalizeLines,
  parseLineEvent,
  toText,
  type BufferedLine,
  type LogQuery,
} from './logstream';
import { Banner, Failure } from './Outcome';

/**
 * A container's logs, one-shot or live.
 *
 * Live is an EventSource rather than a WebSocket for the same reason the server
 * speaks SSE: it carries the Signal K session cookie by itself. What the viewer
 * has to be careful about is the other end of that — an EventSource reconnects
 * on its own, so every way this dialog can end has to close it. A stream left
 * open holds one of the server's slots until the cap refuses the next viewer.
 */

interface Status {
  kind: 'loading' | 'live' | 'ended' | 'idle';
  detail?: string;
}

export function LogViewer({
  container,
  instance,
  onClose,
}: {
  container: DockerContainer;
  /** The selected Portainer; the stream must follow it, not the default. */
  instance: string | undefined;
  onClose: () => void;
}): ReactElement {
  const [query, setQuery] = useState<LogQuery>(DEFAULT_QUERY);
  const [follow, setFollow] = useState(false);
  const [lines, setLines] = useState<BufferedLine[]>([]);
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [stderrOnly, setStderrOnly] = useState(false);
  const [wrap, setWrap] = useState(true);
  /** Bumped to re-run the read without changing what is being asked for. */
  const [reloads, setReloads] = useState(0);

  const pane = useRef<HTMLDivElement>(null);
  // Auto-scroll only while the operator is at the bottom. Yanking the view back
  // down while they are reading something further up is worse than not
  // following at all.
  const pinned = useRef(true);
  const closeRef = useRef<HTMLButtonElement>(null);
  const name = containerName(container.Names);
  const id = container.Id;
  const streaming = follow && canFollow();

  // One effect for both modes: each change of what is being asked for starts
  // over, and its cleanup is the only thing that ends the previous read —
  // whether that was a fetch or a stream, and whether this dialog is closing or
  // the operator has switched instance underneath it.
  useEffect(() => {
    setLines([]);
    setError(undefined);
    setStatus({ kind: 'loading' });
    pinned.current = true;

    if (!streaming) {
      const controller = new AbortController();
      apiGet<unknown>(logPath(id, query, false), instance, controller.signal)
        .then((body) => {
          // Through appendLines rather than straight in: `tail` bounds the
          // entries Docker returns, not the lines they contain — one entry can
          // carry many newlines — so a one-shot read is capped here by the same
          // ceiling a following one is.
          setLines(appendLines([], normalizeLines(body)));
          setStatus({ kind: 'idle' });
        })
        .catch((cause: unknown) => {
          // A cancelled request is this effect being replaced, not a failure.
          if (isAbort(cause)) return;
          setError(asApiError(cause));
          setStatus({ kind: 'idle' });
        });
      return () => controller.abort();
    }

    const source = new EventSource(apiUrl(logPath(id, query, true), instance));
    let closed = false;
    const shut = (): void => {
      closed = true;
      source.close();
    };

    source.addEventListener('open', () => setStatus({ kind: 'live' }));
    source.addEventListener('message', (event: MessageEvent<string>) => {
      const line = parseLineEvent(event.data);
      if (line) setLines((current) => appendLines(current, [line]));
    });
    source.addEventListener('end', (event: MessageEvent<string>) => {
      // Usually Docker: the container stopped. When it was the plugin, the frame
      // says so. Closing here is what stops the EventSource reconnecting into a
      // loop against a stream that is over.
      shut();
      setStatus({
        kind: 'ended',
        detail:
          textField(event.data, 'reason') ?? 'the container stopped or Docker closed the stream',
      });
    });
    source.addEventListener('error', (event: Event) => {
      // Two different events arrive under this name: the server's own error
      // frame, which carries a message, and the browser's connection failure,
      // which carries nothing.
      const data = (event as MessageEvent<unknown>).data;
      const message = textField(data, 'error');
      shut();
      setError(
        message === undefined
          ? new ApiError(
              0,
              'The log stream stopped',
              'the connection to Signal K was lost, or the plugin refused the stream',
            )
          : new ApiError(0, message, textField(data, 'hint'), textField(data, 'detail')),
      );
      setStatus({ kind: 'ended' });
    });

    return () => {
      if (!closed) source.close();
    };
    // `reloads` is a deliberate dependency: it is how Retry re-runs this.
  }, [id, instance, query, streaming, reloads]);

  // Following the tail is the point of following; but only while the operator
  // has not scrolled away to read something.
  useEffect(() => {
    if (!pinned.current) return;
    const element = pane.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [lines]);

  const onScroll = useCallback(() => {
    const element = pane.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    pinned.current = distance < 40;
  }, []);

  const shown = useMemo(
    () => (stderrOnly ? lines.filter((line) => line.stream === 'stderr') : lines),
    [lines, stderrOnly],
  );

  const download = useCallback(() => {
    const blob = new Blob([toText(shown)], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = downloadName(name, instance);
    anchor.click();
    // Revoking immediately would race the click on some browsers; a turn of the
    // event loop is enough and leaves nothing held.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }, [shown, name, instance]);

  return (
    <Dialog
      title={`Logs — ${name}`}
      subtitle={shortId(container.Id)}
      wide
      initialFocus={closeRef}
      onEscape={onClose}
      footer={
        <>
          <button
            type="button"
            className="btn btn-outline-secondary"
            onClick={() => setReloads((count) => count + 1)}
          >
            Reload
          </button>
          <button
            type="button"
            className="btn btn-outline-primary"
            disabled={shown.length === 0}
            onClick={download}
          >
            Download
          </button>
          <button type="button" className="btn btn-secondary" ref={closeRef} onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="d-flex flex-wrap align-items-center gap-3 mb-2">
        <div className="d-flex align-items-center gap-1">
          <label className="form-label mb-0 small text-muted" htmlFor="portainer-logs-tail">
            Lines
          </label>
          <select
            id="portainer-logs-tail"
            className="form-select form-select-sm w-auto"
            value={query.tail}
            onChange={(event) =>
              setQuery((current) => ({ ...current, tail: Number(event.target.value) }))
            }
          >
            {TAIL_CHOICES.map((choice) => (
              <option key={choice} value={choice}>
                {choice}
              </option>
            ))}
          </select>
        </div>

        <div className="d-flex align-items-center gap-1">
          <label className="form-label mb-0 small text-muted" htmlFor="portainer-logs-since">
            Since
          </label>
          <select
            id="portainer-logs-since"
            className="form-select form-select-sm w-auto"
            value={query.sinceSeconds}
            onChange={(event) =>
              setQuery((current) => ({
                ...current,
                sinceSeconds: Number(event.target.value),
              }))
            }
          >
            {SINCE_CHOICES.map((choice) => (
              <option key={choice.seconds} value={choice.seconds}>
                {choice.label}
              </option>
            ))}
          </select>
        </div>

        <Check
          label="Timestamps"
          checked={query.timestamps}
          onChange={(checked) => setQuery((current) => ({ ...current, timestamps: checked }))}
        />
        <Check
          label="Follow"
          checked={follow}
          disabled={!canFollow()}
          title={canFollow() ? undefined : 'This browser cannot follow a stream (no EventSource)'}
          onChange={setFollow}
        />
        <Check label="stderr only" checked={stderrOnly} onChange={setStderrOnly} />
        <Check label="Wrap" checked={wrap} onChange={setWrap} />

        {/* The live region for this dialog. A screen reader hears "Live
            · 412 lines" or "Stream ended" from here — one short sentence
            — rather than every line the container writes. */}
        <span className="small text-muted ms-auto" role="status">
          {describe(status, shown.length)}
        </span>
      </div>

      {error ? (
        <Banner
          kind="danger"
          action={
            <button
              type="button"
              className="btn btn-sm btn-outline-danger"
              onClick={() => setReloads((count) => count + 1)}
            >
              Retry
            </button>
          }
        >
          <Failure error={error} />
        </Banner>
      ) : null}

      <div
        className="border rounded bg-dark text-light p-2 font-monospace small"
        style={{ height: '60vh', overflow: 'auto' }}
        ref={pane}
        onScroll={onScroll}
        role="log"
        // Silenced while following. `role="log"` makes the whole buffer a
        // polite live region, so a followed container reads its own
        // output aloud, without pause and with no way to stop it short of
        // closing the dialog. The status beside the controls carries what
        // is worth announcing instead.
        aria-live={streaming ? 'off' : 'polite'}
        aria-label={`Logs for ${name}`}
      >
        {shown.length === 0 ? (
          <div className="opacity-75">
            {status.kind === 'loading' ? 'Loading…' : 'No log lines'}
          </div>
        ) : (
          shown.map((line) => (
            <div
              // The sequence number the buffer stamped on, never the
              // index: the buffer drops its oldest line once it is full,
              // which shifts every remaining line down a position, and an
              // index key would then match nothing — React would unmount
              // and rebuild all 5000 rows for every single line that
              // arrives.
              key={line.seq}
              className={line.stream === 'stderr' ? 'text-warning' : undefined}
              style={{
                whiteSpace: wrap ? 'pre-wrap' : 'pre',
                overflowWrap: wrap ? 'anywhere' : 'normal',
              }}
            >
              {/* Written out, not only coloured: colour alone is no
                  distinction to an operator who cannot see it, and the
                  downloaded file has marked stderr this way all along. */}
              {line.stream === 'stderr' ? (
                <span className="badge text-bg-warning me-1">stderr</span>
              ) : null}
              {line.text}
            </div>
          ))
        )}
      </div>
    </Dialog>
  );
}

/** What the header says about the stream, beside the line count. */
function describe(status: Status, count: number): string {
  const lines = `${count} line${count === 1 ? '' : 's'}`;
  switch (status.kind) {
    case 'loading':
      return 'Loading…';
    case 'live':
      return `Live · ${lines}`;
    case 'ended':
      return status.detail ? `Stream ended — ${status.detail} · ${lines}` : `Stopped · ${lines}`;
    default:
      return lines;
  }
}

/** One string out of an event's JSON, or undefined when it is not there. */
function textField(data: unknown, field: string): string | undefined {
  if (typeof data !== 'string') return undefined;
  try {
    const value = (JSON.parse(data) as Record<string, unknown> | null)?.[field];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}
