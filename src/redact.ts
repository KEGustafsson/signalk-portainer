/**
 * Credentials must never reach a log line or an HTTP response body. Everything
 * that leaves the plugin passes through here.
 */

const TOKEN_PATTERNS: readonly RegExp[] = [
  /ptr_[A-Za-z0-9+/=_-]+/g,
  // The first part is bounded, as the scheme below is: they are what is retried
  // from every word of a long run that turns out not to be one, and a container
  // decides what is in its log.
  /\beyJ[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_.+/=-]*/g,
  // Credentials embedded in a URL — `https://user:secret@host` — which a
  // transport failure would otherwise quote back at the operator in its hint,
  // and a git repository address for a stack carries as often as not. The
  // password is optional because the common form for a forge token is
  // `https://<token>@host` with no colon at all, and that whole userinfo is
  // the secret rather than half of it. The user is optional too, because that
  // is how redis is addressed, and the password runs to the last `@`: a literal
  // one inside it is accepted by browsers and by Go alike.
  /(\b[a-z][a-z0-9+.-]{0,30}:\/\/)([^/@\s:]*)(?::([^/\s]+))?@/gi,
];

/** What stands in for a secret. Never a value to be sent anywhere. */
export const MASK = '[redacted]';

/**
 * Text that leaves unmasked, because what comes back is written over the
 * original: a compose file or a stack's environment, opened in an editor. Masked
 * on the way out, the mask is what the next deploy would store.
 *
 * `redactValue` passes over anything that is not a plain object, and JSON
 * serializes this as the value it holds, so exempting one field takes nothing
 * more than wrapping it.
 */
export class Verbatim<T> {
  constructor(private readonly value: T) {}

  toJSON(): T {
    return this.value;
  }
}

/**
 * How each pattern is replaced. The URL one keeps the scheme, and keeps the
 * user only where there is a password to take its place — userinfo with no
 * password is a token, and naming it would be publishing it.
 */
const REPLACEMENTS: readonly (string | ((...groups: string[]) => string))[] = [
  MASK,
  MASK,
  (_match: string, scheme: string, user: string, password?: string) =>
    password === undefined ? `${scheme}${MASK}@` : `${scheme}${user}:${MASK}@`,
];

/**
 * Compared after lowercasing and stripping `_` and `-`, so `apiKey`, `api_key`,
 * `api-key` and `X-API-Key` all collapse onto the same entry.
 *
 * `ca` and `servername` are deliberately absent: a CA certificate is public
 * material and masking it would hide useful diagnostic detail.
 */
const SECRET_KEYS = new Set([
  'apikey',
  'xapikey',
  'apitoken',
  'accesstoken',
  'refreshtoken',
  'password',
  'passwd',
  'secret',
  'jwt',
  'token',
  'authorization',
  'cookie',
]);

function isSecretKey(key: string): boolean {
  return SECRET_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''));
}

/** True for `{}` literals and null-prototype objects, false for Date, Map, Error, Buffer… */
function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Replaces anything that looks like a credential in free text. */
export function redactText(input: string): string {
  return TOKEN_PATTERNS.reduce((text, pattern, index) => {
    const replacement = REPLACEMENTS[index] ?? MASK;
    return typeof replacement === 'string'
      ? text.replace(pattern, replacement)
      : text.replace(pattern, replacement);
  }, input);
}

/**
 * Deep-copies a value with secret-looking keys replaced. Used on every facade
 * response and on anything handed to the debug logger.
 *
 * Non-plain objects (Date, Map, Set, Error, Buffer) are passed through rather
 * than rebuilt from their entries, which would silently reduce them to `{}`.
 * Cycles are broken rather than followed.
 */
export function redactValue<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value === 'string') return redactText(value) as unknown as T;
  if (value === null || typeof value !== 'object') return value;

  const object = value as unknown as object;
  if (seen.has(object)) return '[circular]' as unknown as T;

  if (Array.isArray(value)) {
    seen.add(object);
    // Read back as `unknown[]` rather than the `any[]` that `Array.isArray`
    // narrows a generic to: every element is about to be walked, and `any`
    // would make the walk's own return type unchecked.
    const items = (value as unknown[]).map((item: unknown) =>
      redactValue(item, seen),
    ) as unknown as T;
    // Dropped again on the way out: `seen` is the path from the root, not every
    // object ever visited. Left in, it detects repetition rather than cycles,
    // and one object referenced twice — the same container listed under two
    // keys, the same row in a list — comes out as "[circular]" the second time.
    seen.delete(object);
    return items;
  }

  if (!isPlainObject(object)) return value;

  seen.add(object);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSecretKey(key)
      ? item === '' || item === undefined || item === null
        ? item
        : MASK
      : redactValue(item, seen);
  }
  seen.delete(object);
  return out as unknown as T;
}
