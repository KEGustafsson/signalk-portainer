import type { ReactElement } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { apiGet, asApiError, isAbort } from './api';
import { imageReferenceProblem } from './control';
import { ActionDialog } from './Dialog';
import type { Outcome } from './Outcome';

/** A registry the plugin offered, as the picker needs it. */
interface RegistryOption {
  id: number;
  name: string;
  authenticated: boolean;
}

/**
 * Fetching an image, and choosing which registry to fetch it from.
 *
 * The registry list is the point of this dialog. A pull of `nginx:alpine`
 * needs no login and worked before there was a picker; a pull of
 * `ghcr.io/owner/private:1.4` failed with a registry error and no way to do
 * anything about it. Portainer already holds the credentials — the plugin
 * names the registry and Portainer substitutes them, so nothing secret is
 * typed here or held by the panel.
 *
 * Anonymous stays the default. It is what Docker Hub wants, it is what most
 * boats pull, and a registry chosen by accident turns a working pull into an
 * authentication failure.
 */
export function ImagePullDialog({
  instance,
  busy,
  outcome,
  onCancel,
  onConfirm,
}: {
  instance: string | undefined;
  busy: boolean;
  /** The last attempt's outcome, kept in the dialog so it can be retried. */
  outcome?: Outcome;
  onCancel: () => void;
  onConfirm: (request: { reference: string; registryId?: number }) => void;
}): ReactElement {
  const [reference, setReference] = useState('');
  const [registry, setRegistry] = useState('');
  /** What Portainer offered, or why that could not be read; undefined until it answers. */
  const [offer, setOffer] = useState<{ registries: RegistryOption[]; problem?: string }>();
  const referenceRef = useRef<HTMLInputElement>(null);
  const referenceId = useId();
  const registryId = useId();

  // Read here rather than on the poll: registries change when an operator adds
  // one. A failure is shown rather than thrown, because an anonymous pull works
  // without the list.
  useEffect(() => {
    const controller = new AbortController();
    apiGet<{ registries?: unknown }>('/registries', instance, controller.signal)
      .then((body) => setOffer({ registries: registryOptions(body.registries) }))
      .catch((cause: unknown) => {
        if (!isAbort(cause)) setOffer({ registries: [], problem: asApiError(cause).message });
      });
    return () => controller.abort();
  }, [instance]);

  const registries = offer?.registries ?? [];
  const chosen = registries.find((entry) => String(entry.id) === registry);
  const problem = imageReferenceProblem(reference);
  const ready = reference.trim().length > 0 && problem === undefined;

  const submit = (): void => {
    if (!ready || busy) return;
    onConfirm({
      reference: reference.trim(),
      ...(registry === '' ? {} : { registryId: Number(registry) }),
    });
  };

  return (
    <ActionDialog
      title="Fetch an image"
      action="Fetch"
      working="Fetching…"
      variant="primary"
      busy={busy}
      blocked={!ready}
      // The box to fill in, unlike the destructive dialogs where focus lands on
      // Cancel: there is nothing here to do by accident.
      initialFocus={referenceRef}
      outcome={outcome}
      onCancel={onCancel}
      onConfirm={submit}
    >
      <div className="mb-3">
        <label className="form-label small text-muted" htmlFor={referenceId}>
          Image
        </label>
        <input
          id={referenceId}
          className="form-control form-control-sm font-monospace"
          ref={referenceRef}
          value={reference}
          placeholder="ghcr.io/owner/app:1.4"
          readOnly={busy}
          aria-invalid={problem !== undefined}
          onChange={(event) => setReference(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit();
          }}
        />
        {problem ? <div className="form-text text-danger">{problem}</div> : null}
      </div>

      <label className="form-label small text-muted" htmlFor={registryId}>
        Registry
      </label>
      <select
        id={registryId}
        className="form-select form-select-sm"
        value={registry}
        disabled={busy || registries.length === 0}
        onChange={(event) => setRegistry(event.target.value)}
      >
        <option value="">None — pull anonymously</option>
        {registries.map((entry) => (
          <option key={entry.id} value={String(entry.id)}>
            {entry.name}
            {entry.authenticated ? '' : ' (no credentials)'}
          </option>
        ))}
      </select>
      <div className={`form-text ${offer?.problem ? 'text-danger' : 'text-muted'}`}>
        {!offer
          ? 'Asking Portainer for its registries…'
          : offer.problem
            ? `Portainer's registries could not be read: ${offer.problem}. An anonymous pull still works.`
            : registries.length === 0
              ? 'Portainer has no registries configured, so only anonymous pulls are possible.'
              : chosen?.authenticated === false
                ? 'Portainer holds no credentials for this one, so the pull is anonymous either way.'
                : 'Credentials stay in Portainer — the plugin only names the registry.'}
      </div>
    </ActionDialog>
  );
}

/**
 * The registries the facade offered, made safe to render.
 *
 * `apiGet` casts whatever came back. A registry with no numeric id could not
 * be pulled through anyway, and a body that is not a list would throw from
 * `.map` during render — inside someone else's admin UI, which takes their
 * tree down and not just this panel.
 */
function registryOptions(value: unknown): RegistryOption[] {
  if (!Array.isArray(value)) return [];
  return (value as Partial<RegistryOption>[]).flatMap((entry) =>
    typeof entry?.id === 'number'
      ? [
          {
            id: entry.id,
            name:
              typeof entry.name === 'string' && entry.name ? entry.name : `Registry ${entry.id}`,
            authenticated: entry.authenticated === true,
          },
        ]
      : [],
  );
}
