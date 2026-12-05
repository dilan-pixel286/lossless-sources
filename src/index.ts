import { HifiApi } from "./hifi";
import type { Fetcher } from "./http";
import { Monochrome } from "./monochrome";
import { NetEase } from "./netease";
import { cacheDownStore, type DownStore, SourceList } from "./sources";
import type { TrackSource } from "./types";

export const MANIFEST = {
  id: "io.github.kipavy.lossless-sources",
  name: "Lossless Sources",
  version: "1.2.0",
  description: "Lossless FLAC from public sources (NetEase via GDStudio, Monochrome, hifi-api). No account, no settings.",
  resources: ["search", "stream"],
};

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

/**
 * BitChord sends the tier it wants as `quality`: LOSSLESS, or HIGH/LOW when the
 * network has a cap. This addon only has lossless, so a capped request is
 * answered with nothing and BitChord moves to its next source.
 */
export function wantsLossless(quality: string | null): boolean {
  return quality === null || quality === "" || quality.toUpperCase() === "LOSSLESS";
}

/** BitChord's folded query first, then the track's own "title artist", then the title alone. */
export function queriesFor(params: URLSearchParams): string[] {
  const title = params.get("title")?.trim() ?? "";
  const artist = params.get("artist")?.trim() ?? "";
  const candidates = [params.get("q")?.trim() ?? "", [title, artist].filter(Boolean).join(" "), title];
  return [...new Set(candidates.filter((q) => q !== ""))];
}

export interface AppOptions {
  /** Waits between retries of one upstream call; tests pass zeros. */
  monochromeRetryMs?: number[];
  hifiRetryMs?: number[];
  /** Shares "this host just failed" across isolates; null keeps it in memory only. */
  downStore?: DownStore | null;
}

export function createApp(fetcher: Fetcher, options: AppOptions = {}) {
  const sources = new SourceList(fetcher, Date.now, undefined, options.downStore ?? null);
  // Preference order: the first source with any result answers the search.
  const backends: TrackSource[] = [
    new NetEase(fetcher, sources),
    new Monochrome(fetcher, sources, options.monochromeRetryMs),
    new HifiApi(fetcher, sources, options.hifiRetryMs),
  ];

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: JSON_HEADERS });
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405);

    if (path === "" || path === "/manifest.json") return json(MANIFEST);

    if (path === "/search") {
      const queries = queriesFor(url.searchParams);
      if (queries.length === 0 || !wantsLossless(url.searchParams.get("quality"))) return json({ tracks: [] });
      for (const backend of backends) {
        const tracks = await backend.search(queries);
        if (tracks.length > 0) return json({ tracks });
      }
      return json({ tracks: [] });
    }

    const streamMatch = path.match(/^\/stream\/(.+)$/);
    if (streamMatch) {
      if (!wantsLossless(url.searchParams.get("quality"))) return json({ error: "Lossless only" }, 404);
      const id = decodeURIComponent(streamMatch[1]);
      const separator = id.indexOf(":");
      const backend = backends.find((b) => b.prefix === id.slice(0, separator));
      if (separator < 0 || !backend) return json({ error: "Unknown track id" }, 404);
      const stream = await backend.stream(id.slice(separator + 1));
      return stream ? json(stream) : json({ error: "No lossless stream for this track right now" }, 404);
    }

    return json({ error: "Not found" }, 404);
  };
}

let app: ReturnType<typeof createApp> | undefined;

export default {
  async fetch(request: Request): Promise<Response> {
    app ??= createApp((input, init) => fetch(input, init), { downStore: cacheDownStore(caches.default) });
    try {
      return await app(request);
    } catch (error) {
      return json({ error: `Internal error: ${(error as Error).message}` }, 500);
    }
  },
};
