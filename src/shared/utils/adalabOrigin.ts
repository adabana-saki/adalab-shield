/**
 * Origin checks for the adalab study (adalab focus) integration.
 *
 * Only the production web app may drive the blocking state. The Vite dev
 * server on localhost:5173 is trusted only in development builds, so a
 * released extension cannot be controlled by an arbitrary local process
 * that happens to listen on that port.
 */

export const ADALAB_PROD_HOST = 'study.adalabtech.com';
const DEV_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);
const DEV_PORT = '5173';

interface LocationLike {
  readonly protocol: string;
  readonly hostname: string;
  readonly port: string;
}

/**
 * True when localhost:5173 may act as adalab study:
 * - the Vite dev server (`import.meta.env.DEV`), or
 * - a build made with `VITE_ADALAB_ALLOW_LOCALHOST=true` (E2E only; never set
 *   it for release builds).
 * Falls back to false (secure default) when the flags are unavailable.
 */
export function isDevBuild(): boolean {
  try {
    const env = (
      import.meta as unknown as {
        env?: { DEV?: unknown; VITE_ADALAB_ALLOW_LOCALHOST?: unknown };
      }
    ).env;
    return env?.DEV === true || env?.VITE_ADALAB_ALLOW_LOCALHOST === 'true';
  } catch {
    return false;
  }
}

export function isAdalabLocation(
  loc: LocationLike,
  allowDev: boolean = isDevBuild()
): boolean {
  if (loc.hostname === ADALAB_PROD_HOST) {
    return loc.protocol === 'https:';
  }
  return allowDev && DEV_HOSTS.has(loc.hostname) && loc.port === DEV_PORT;
}

export function isAdalabUrl(
  url: string | undefined,
  allowDev: boolean = isDevBuild()
): boolean {
  if (url === undefined || url === '') {
    return false;
  }
  try {
    return isAdalabLocation(new URL(url), allowDev);
  } catch {
    return false;
  }
}
