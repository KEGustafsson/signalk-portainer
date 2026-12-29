import type { ReactElement } from 'react';
import { useId, useRef, useState } from 'react';
import { ActionDialog, Check } from './Dialog';
import type { Outcome } from './Outcome';
import { autoUpdateOf, intervalProblem, webhookUrl } from './stackcontrol';
import type { Stack } from '../types';

/**
 * A git stack's auto-update, which is Portainer redeploying it by itself.
 *
 * Two independent triggers, and a stack may have either, both or neither: a
 * timer that re-reads the repository on a schedule, and a URL that redeploys
 * it whenever something pushes to that URL. The plugin could read both before
 * this dialog existed and change neither.
 *
 * The schedule is the one that costs. Each poll is a git fetch from the boat,
 * so the interval is a bandwidth decision, not a freshness one — which is why
 * turning it off is offered as plainly as turning it on, and why nothing here
 * is enabled by default.
 */
export function StackAutoUpdateDialog({
  stack,
  baseUrl,
  busy,
  outcome,
  onCancel,
  onConfirm,
}: {
  stack: Stack;
  /** Where this Portainer answers, so the webhook URL can be shown in full. */
  baseUrl?: string;
  busy: boolean;
  /** How the last save went. Kept here, beside the settings that caused it. */
  outcome?: Outcome;
  onCancel: () => void;
  onConfirm: (settings: {
    interval?: string;
    webhook?: boolean;
    pullImage?: boolean;
    force?: boolean;
  }) => void;
}): ReactElement {
  const held = autoUpdateOf(stack);
  const [polling, setPolling] = useState(held.interval !== undefined);
  const [interval, setInterval] = useState(held.interval ?? '30m');
  const [webhook, setWebhook] = useState(held.webhook !== undefined);
  const [pullImage, setPullImage] = useState(held.pullImage);
  const [force, setForce] = useState(held.force);
  const firstRef = useRef<HTMLInputElement>(null);

  const intervalId = useId();

  // A blank box is not yet a mistake while typing, so `intervalProblem` says
  // nothing about it — but submitting one is: the facade reads an empty
  // interval as "do not poll", so pressing Save with the box cleared would
  // turn auto-update off rather than schedule it.
  const blank = polling && interval.trim() === '';
  const problem = polling ? intervalProblem(interval) : undefined;
  const ready = !blank && problem === undefined;
  const anything = polling || webhook;
  const url = held.webhook === undefined ? undefined : webhookUrl(baseUrl, held.webhook);

  const submit = (): void => {
    if (!ready || busy) return;
    onConfirm({
      ...(polling ? { interval: interval.trim() } : {}),
      ...(webhook ? { webhook: true } : {}),
      ...(anything ? { pullImage, force } : {}),
    });
  };

  return (
    <ActionDialog
      title={`Auto-update ${stack.Name}`}
      action={anything ? 'Save' : 'Turn off'}
      working="Saving…"
      variant={anything ? 'primary' : 'warning'}
      busy={busy}
      blocked={!ready}
      initialFocus={firstRef}
      outcome={outcome}
      onCancel={onCancel}
      onConfirm={submit}
    >
      <p className="small text-muted">
        Portainer redeploys this stack from{' '}
        <span className="font-monospace">{stack.GitConfig?.URL}</span> on its own. Leave both off
        and only this panel deploys it.
      </p>

      <Check
        label="Check the repository on a schedule"
        inputRef={firstRef}
        checked={polling}
        disabled={busy}
        onChange={setPolling}
      />
      {polling ? (
        <div className="mt-2 mb-3 ms-4">
          <label className="form-label small text-muted" htmlFor={intervalId}>
            Every
          </label>
          <input
            id={intervalId}
            className="form-control form-control-sm font-monospace"
            style={{ maxWidth: '10rem' }}
            value={interval}
            placeholder="30m"
            readOnly={busy}
            aria-invalid={problem !== undefined}
            onChange={(event) => setInterval(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submit();
            }}
          />
          {problem ? (
            <div className="form-text text-danger">{problem}</div>
          ) : (
            <div className="form-text text-muted">Each check is a git fetch over this link.</div>
          )}
        </div>
      ) : null}

      <Check
        label="Redeploy when a URL is called"
        checked={webhook}
        disabled={busy}
        onChange={setWebhook}
      />
      {webhook ? (
        <div className="mt-2 mb-3 ms-4">
          {url ? (
            <>
              <div className="form-text text-muted">
                Call this from wherever the repository is pushed:
              </div>
              <code className="small user-select-all d-block text-break">{url}</code>
              {url.startsWith('http://') ? (
                // Not hidden for an http Portainer: the address is the one the
                // plugin is configured with, a LAN Portainer on http is supported
                // and documented, and the URL is on Portainer's own page anyway.
                // Worth saying plainly though — this URL is the whole credential.
                <div className="form-text text-warning-emphasis">
                  This Portainer is reached over http, so the URL travels in cleartext to anyone on
                  the path.
                </div>
              ) : null}
            </>
          ) : held.webhook !== undefined ? (
            <div className="form-text text-muted">
              Webhook <span className="font-monospace">{held.webhook}</span> on this
              Portainer&apos;s <span className="font-monospace">/api/stacks/webhooks/</span> route.
            </div>
          ) : (
            <div className="form-text text-muted">
              The URL is shown once Portainer has it. Anyone who has it can redeploy this stack.
            </div>
          )}
        </div>
      ) : null}

      {anything ? (
        <>
          <hr />
          <Check
            label="Pull the images again, not just the compose file"
            checked={pullImage}
            disabled={busy}
            onChange={setPullImage}
          />
          <Check
            label="Redeploy even when the repository has not changed"
            checked={force}
            disabled={busy}
            onChange={setForce}
          />
        </>
      ) : (
        <p className="small text-warning-emphasis mb-0">
          Saving with both off turns auto-update off.
        </p>
      )}
    </ActionDialog>
  );
}
