// WIN-010 (docs/plans/phase-5-windows.md P13 round 9, A7 round 9): what a recording fake saw that
// production must never cause. libuv's Windows `lstat` follows a reparse point that its `readlink`
// cannot read, so a fake that models it records `FOLLOW <entry>` for any call that crosses such an
// entry, and `CONTACT <host>` when the entry leads to a share. Each fake handed to production is
// wrapped by `guarded`, which records any access to a member outside the seam's interface (as it is
// after the WIN-010 change) as a violation, and any error a fake throws or rejects with that has no
// errno-shaped `code` as `NON-ERRNO`. The member is still served, so code that calls `lstat` runs
// on and records the follow, instead of throwing a TypeError that a walker would catch.

/** What a fake saw that a case must show empty. */
export interface Witness {
  /** `FOLLOW <entry>`: a call crossed a reparse point that `readlink` cannot read. */
  follow: string[];
  /** `CONTACT <host>`: such a crossing reached a share. */
  contact: string[];
  /** A member outside the interface: its name when served, `MISSING <name>` when absent. */
  violations: string[];
  /** `NON-ERRNO <member>`: an error without a string `code` left a fake's member. */
  nonErrno: string[];
}

export function newWitness(): Witness {
  return { follow: [], contact: [], violations: [], nonErrno: [] };
}

/** The four lists, for one combined `expect(...).toEqual(CLEAN)` that names the red reason. */
export function seen(witness: Witness): Witness {
  return {
    follow: [...witness.follow],
    contact: [...witness.contact],
    violations: [...new Set(witness.violations)],
    nonErrno: [...witness.nonErrno],
  };
}

/**
 * The witness in one line, `clean` when every list is empty: a case asserts
 * `expect(report(witness)).toBe('clean')`, so a red run names its reason (FOLLOW, CONTACT, a
 * violation such as `lstat`, MISSING or NON-ERRNO) in the failure message.
 */
export function report(witness: Witness): string {
  const parts = [
    ...witness.follow,
    ...witness.contact,
    ...[...new Set(witness.violations)].map((name) => `VIOLATION ${name}`),
    ...witness.nonErrno,
  ];
  return parts.length === 0 ? 'clean' : parts.join('; ');
}

export const CLEAN: Witness = { follow: [], contact: [], violations: [], nonErrno: [] };

/** The members of each file-system seam after the WIN-010 change (no `lstat` anywhere). */
export const SEAM = {
  /** `PathOracleFs`. */
  oracle: [
    'exists',
    'realpath',
    'realpathNative',
    'stat',
    'readdir',
    'entries',
    'readlink',
    'resolveRootRelative',
  ],
  /** `LinkFs` and `AsyncLinkFs`. */
  link: ['entries', 'readlink', 'resolveRootRelative'],
  /** `AsyncRealLinkFs` and `FolderFs`. */
  folder: ['entries', 'readlink', 'realpathNative', 'resolveRootRelative'],
  /** `ScanFs`. */
  scan: ['entries', 'readlink'],
  /** `FolderFs & ScanFs` (`NODE_FOLDER_FS`). */
  folderScan: ['entries', 'readlink', 'realpathNative', 'resolveRootRelative'],
  /** `ImportFs`. */
  import: [
    'realpath',
    'stat',
    'readFile',
    'entries',
    'readlink',
    'resolveRootRelative',
    'openDocument',
  ],
} as const;

const errno = (err: unknown): boolean =>
  typeof (err as { code?: unknown } | undefined)?.code === 'string';

/** `fn`, bound to `self`, with each thrown or rejected error that has no errno code recorded. */
function watched(
  name: string,
  fn: (...args: unknown[]) => unknown,
  self: object,
  witness: Witness,
): (...args: unknown[]) => unknown {
  return (...args: unknown[]) => {
    let out: unknown;
    try {
      out = fn.apply(self, args);
    } catch (err) {
      if (!errno(err)) witness.nonErrno.push(`NON-ERRNO ${name}`);
      throw err;
    }
    if (out instanceof Promise) {
      out.catch((err: unknown) => {
        if (!errno(err)) witness.nonErrno.push(`NON-ERRNO ${name}`);
      });
    }
    return out;
  };
}

/**
 * `target` as production sees it: members of `allowed` pass through (methods bound to `target`);
 * any other string member is recorded in `witness.violations` and still served when present, and
 * any absent member is recorded as `MISSING <name>`.
 * `then` and symbols pass through unrecorded, so the object is never taken for a promise.
 */
export function guarded<T extends object>(
  target: T,
  allowed: readonly string[],
  witness: Witness,
): T {
  return new Proxy(target, {
    get(object, prop) {
      if (typeof prop !== 'string' || prop === 'then') return Reflect.get(object, prop);
      const value: unknown = Reflect.get(object, prop);
      // An absent member is recorded whether the seam has it or not: a walker that caught the
      // TypeError would otherwise answer fail-closed with a clean witness (critic F1, mirrored).
      if (value === undefined) witness.violations.push(`MISSING ${prop}`);
      else if (!allowed.includes(prop)) witness.violations.push(prop);
      return typeof value === 'function'
        ? watched(prop, value as (...args: unknown[]) => unknown, object, witness)
        : value;
    },
  });
}

/** A share's host in a path or link target (`\\host\…`, `//host/…`, `\??\UNC\host\…`), if any. */
export function shareHost(path: string): string | undefined {
  const unc = /^\\\?\?\\UNC\\([^\\]+)/i.exec(path) ?? /^\\\\\?\\UNC\\([^\\]+)/i.exec(path);
  if (unc) return unc[1];
  if (/^[\\/]{2}[?.][\\/]/.test(path)) return undefined;
  return /^[\\/]{2}([^\\/]+)/.exec(path)?.[1];
}

/** An errno-shaped error, as Node's file-system calls throw. */
export function errnoError(code: string, call: string, path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${call} '${path}'`), { code, syscall: call, path });
}
