import { type Fetcher, getJson } from "./http";

export type SourceType = "monochrome" | "hifi-api" | "netease";

export interface SourceEntry {
  type: SourceType;
  base: string;
}

/** Rewritten by the probe in the Spotube plugin's repository, which only keeps
 * hosts that served a real, decodable stream. Both projects share it. */
export const REMOTE_URL =
  "https://raw.githubusercontent.com/kipavy/spotube-plugin-lossless-sources/main/sources.json";

/** The probe runs every few hours; an hour of reuse costs nothing in freshness. */
export const LIST_TTL_MS = 60 * 60 * 1000;

/**
 * How long a host that just failed is skipped. A dead Monochrome origin takes
 * the full timeout to fail, and BitChord searches every track of a queue: without
 * this, each of them would pay that wait again while the listener sits on
 * "improving quality".
 */
export const DOWN_FOR_MS = 2 * 60 * 1000;

/** Used only when GitHub has never answered. The published list is authoritative:
 * the probe already dropped the hosts that serve nothing, and asking them anyway
 * only adds waiting. */
export const DEFAULT_SOURCES: SourceEntry[] = [
  { type: "netease", base: "https://music-api.gdstudio.xyz" },
];

const TYPES: readonly string[] = ["monochrome", "hifi-api", "netease"];

export function normalize(base: unknown): string | null {
  if (typeof base !== "string") return null;
  const url = base.trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(url) ? url : null;
}

/** Normalised and deduplicated; unknown types and non-http URLs dropped. */
export function clean(entries: SourceEntry[]): SourceEntry[] {
  const seen = new Set<string>();
  const out: SourceEntry[] = [];
  for (const entry of entries) {
    const base = normalize(entry.base);
    if (!base || !TYPES.includes(entry.type)) continue;
    const key = `${entry.type} ${base}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type: entry.type, base });
  }
  return out;
}

export function parseList(payload: any): SourceEntry[] | null {
  const items = payload?.sources;
  if (!Array.isArray(items)) return null;
  const entries = clean(
    items
      .filter((item) => typeof item?.type === "string" && typeof item?.base === "string")
      .map((item) => ({ type: item.type, base: item.base }) as SourceEntry),
  );
  return entries.length > 0 ? entries : null;
}

/**
 * Where "this host just failed" is remembered beyond one isolate. Cloudflare
 * spreads requests over many isolates, so an in-memory flag alone would let every
 * other isolate pay the full timeout again.
 */
export interface DownStore {
  isDown(base: string): Promise<boolean>;
  markDown(base: string, ttlMs: number): Promise<void>;
}

/** The datacenter's Cache API: shared by every isolate there, expires on its own. */
export function cacheDownStore(cache: Cache): DownStore {
  const key = (base: string) => `https://down.lossless-sources.internal/${encodeURIComponent(base)}`;
  return {
    async isDown(base) {
      return (await cache.match(key(base)).catch(() => undefined)) !== undefined;
    },
    async markDown(base, ttlMs) {
      const res = new Response("down", { headers: { "Cache-Control": `max-age=${Math.ceil(ttlMs / 1000)}` } });
      await cache.put(key(base), res).catch(() => undefined);
    },
  };
}

/**
 * Resolves the list once per isolate per hour; a failed fetch keeps the last good
 * list. Also remembers which hosts just failed, so they are skipped for a while.
 */
export class SourceList {
  private entries: SourceEntry[] | null = null;
  private fetchedAt = 0;
  private readonly downUntil = new Map<string, number>();

  constructor(
    private readonly fetcher: Fetcher,
    private readonly now: () => number = Date.now,
    private readonly remoteUrl: string = REMOTE_URL,
    private readonly shared: DownStore | null = null,
  ) {}

  async resolve(): Promise<SourceEntry[]> {
    if (this.entries && this.now() - this.fetchedAt < LIST_TTL_MS) return this.entries;
    const remote = parseList(await getJson(this.fetcher, this.remoteUrl));
    if (remote) {
      this.entries = remote;
      this.fetchedAt = this.now();
    }
    return this.entries ?? DEFAULT_SOURCES;
  }

  /** Hosts of one type, in published order, minus the ones that just failed. */
  async basesFor(type: SourceType): Promise<string[]> {
    const bases = (await this.resolve()).filter((e) => e.type === type).map((e) => e.base);
    const down = await Promise.all(bases.map((base) => this.isDown(base)));
    return bases.filter((_, i) => !down[i]);
  }

  async markDown(base: string): Promise<void> {
    this.downUntil.set(base, this.now() + DOWN_FOR_MS);
    await this.shared?.markDown(base, DOWN_FOR_MS);
  }

  async isDown(base: string): Promise<boolean> {
    if ((this.downUntil.get(base) ?? 0) > this.now()) return true;
    return (await this.shared?.isDown(base)) ?? false;
  }
}
