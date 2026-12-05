/** How long one upstream request may take before the next host is tried. A dead
 * Monochrome origin answers 522 only after ~39 s; a healthy one answers in well under a second. */
export const UPSTREAM_TIMEOUT_MS = 5_000;

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A fetch that never throws: null on network failure or timeout. */
export async function tryFetch(
  fetcher: Fetcher,
  url: string,
  init: RequestInit = {},
  timeoutMs = UPSTREAM_TIMEOUT_MS,
): Promise<Response | null> {
  try {
    return await fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return null;
  }
}

/** GET and parse JSON; null on anything unexpected, so the caller falls through. */
export async function getJson(fetcher: Fetcher, url: string): Promise<any | null> {
  const res = await tryFetch(fetcher, url, { headers: { Accept: "application/json" } });
  if (!res || !res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}
