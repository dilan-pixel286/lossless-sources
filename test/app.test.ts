import { describe, expect, it } from "vitest";
import { decodeStream } from "../src/hifi";
import type { Fetcher } from "../src/http";
import { createApp, MANIFEST, queriesFor } from "../src/index";
import { flacStream } from "../src/monochrome";
import { clean, DEFAULT_SOURCES, DOWN_FOR_MS, LIST_TTL_MS, REMOTE_URL, SourceList } from "../src/sources";

const MONO = "https://tracks.monochrome.st";
const HIFI = "https://hifi-api-w9y8.onrender.com";
const HIFI2 = "https://hifi-api-bffw.onrender.com";

type Handler = (url: string, init?: RequestInit) => Response | null | Promise<Response | null>;

/** Answers from the first handler that returns a response; anything unrouted is a network error. */
function fakeFetch(...handlers: Handler[]) {
  const calls: string[] = [];
  const fetcher: Fetcher = async (url, init) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    for (const handler of handlers) {
      const res = await handler(url, init);
      if (res) return res;
    }
    throw new TypeError(`network error: ${url}`);
  };
  return { fetcher, calls };
}

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const route = (prefix: string, make: (url: string, init?: RequestInit) => Response): Handler =>
  (url, init) => (url.startsWith(prefix) ? make(url, init) : null);

const publishedList = (sources: unknown[]) => route(REMOTE_URL, () => jsonRes({ sources }));
const monoOnly = publishedList([{ type: "monochrome", base: MONO }]);

const monoSearch = (tracks: unknown[]) => route(`${MONO}/search/tracks`, () => jsonRes({ tracks }));

const btsManifest = (url: string, codecs: string) =>
  btoa(JSON.stringify({ mimeType: "audio/flac", codecs, urls: [url] }));

const app = (fetcher: Fetcher) => createApp(fetcher, { monochromeRetryMs: [0, 0], hifiRetryMs: [0, 0] });
const get = async (handle: ReturnType<typeof createApp>, path: string) => {
  const res = await handle(new Request(`https://addon.test${path}`));
  return { status: res.status, body: (await res.json()) as any };
};

describe("manifest", () => {
  it("is served at /manifest.json and at the root", async () => {
    const handle = app(fakeFetch().fetcher);
    for (const path of ["/manifest.json", "/"]) {
      const { status, body } = await get(handle, path);
      expect(status).toBe(200);
      expect(body).toEqual(MANIFEST);
    }
    expect(MANIFEST.resources).toContain("search");
    expect(MANIFEST.id).not.toBe("");
  });
});

describe("search", () => {
  it("maps Monochrome rows and drops unplayable ones", async () => {
    const { fetcher, calls } = fakeFetch(
      monoOnly,
      monoSearch([
        { id: 42, title: "One More Time", artistNames: ["Daft Punk", ""], duration: 320_000, artwork: "https://a/1.jpg" },
        { id: 43, title: "No file", artistNames: ["X"], duration: 1000, playable: false },
      ]),
    );
    const { body } = await get(app(fetcher), "/search?q=daft%20punk%20one%20more%20time&quality=LOSSLESS");
    expect(body.tracks).toEqual([
      {
        id: "mono:42:320000",
        title: "One More Time",
        artist: "Daft Punk",
        duration: 320,
        artworkURL: "https://a/1.jpg",
        format: "flac",
        audioQuality: "LOSSLESS",
      },
    ]);
    expect(calls).toContain(`GET ${MONO}/search/tracks?q=daft%20punk%20one%20more%20time&limit=20`);
  });

  it("falls back to the title alone when the full query finds nothing", async () => {
    const { fetcher, calls } = fakeFetch(
      monoOnly,
      route(`${MONO}/search/tracks?q=Gehra%20Hua&`, () => jsonRes({ tracks: [{ id: 7, title: "Gehra Hua", artistNames: ["A"], duration: 1000 }] })),
      monoSearch([]),
    );
    const { body } = await get(app(fetcher), "/search?q=gehra%20hua%20arijit&title=Gehra%20Hua&artist=Arijit");
    expect(body.tracks.map((t: any) => t.id)).toEqual(["mono:7:1000"]);
    expect(calls.filter((c) => c.includes("/search/tracks"))).toHaveLength(3);
  });

  it("asks hifi-api when Monochrome is down, and maps Tidal rows", async () => {
    const { fetcher } = fakeFetch(
      publishedList([
        { type: "monochrome", base: MONO },
        { type: "hifi-api", base: HIFI },
      ]),
      route(`${MONO}/`, () => new Response("error code: 522", { status: 522 })),
      route(`${HIFI}/search/`, () =>
        jsonRes({
          data: {
            items: [
              {
                id: 99,
                title: "Song",
                duration: 200,
                audioQuality: "HI_RES_LOSSLESS",
                artist: { name: "Main" },
                artists: [{ name: "Main" }, { name: "Feat" }],
                album: { title: "LP", cover: "ab-cd" },
              },
            ],
          },
        }),
      ),
    );
    const { body } = await get(app(fetcher), "/search?q=song");
    expect(body.tracks).toEqual([
      {
        id: "tidal:99",
        title: "Song",
        artist: "Main, Feat",
        album: "LP",
        duration: 200,
        artworkURL: "https://resources.tidal.com/images/ab/cd/640x640.jpg",
        format: "flac",
        audioQuality: "HI_RES_LOSSLESS",
      },
    ]);
  });

  it("answers nothing for a capped (non-lossless) request without calling upstream", async () => {
    const { fetcher, calls } = fakeFetch(monoOnly, monoSearch([{ id: 1, title: "x", artistNames: [], duration: 1 }]));
    for (const quality of ["HIGH", "LOW"]) {
      const { body } = await get(app(fetcher), `/search?q=x&quality=${quality}`);
      expect(body.tracks).toEqual([]);
    }
    expect(calls).toEqual([]);
  });

  it("returns an empty list when every source is unreachable", async () => {
    const { status, body } = await get(app(fakeFetch().fetcher), "/search?q=anything");
    expect(status).toBe(200);
    expect(body.tracks).toEqual([]);
  });
});

describe("stream", () => {
  it("checks the Monochrome file and reads Hi-Res off its bitrate", async () => {
    // 24-bit/96 kHz FLAC averages ~3.5 Mbit/s: 100 s -> ~44 MB.
    const { fetcher } = fakeFetch(
      monoOnly,
      route(`${MONO}/track/42`, () => new Response(null, { status: 200, headers: { "content-length": "44000000" } })),
    );
    const { status, body } = await get(app(fetcher), "/stream/mono%3A42%3A100000?quality=LOSSLESS");
    expect(status).toBe(200);
    expect(body).toMatchObject({ url: `${MONO}/track/42`, codec: "flac", manifest: "none", sampleRate: 96000, bitDepth: 24 });
  });

  it("retries a 5xx, then answers", async () => {
    let n = 0;
    const { fetcher } = fakeFetch(
      monoOnly,
      route(`${MONO}/track/5`, () => new Response(null, { status: n++ === 0 ? 521 : 200 })),
    );
    const { status } = await get(app(fetcher), "/stream/mono:5:0");
    expect(status).toBe(200);
    expect(n).toBe(2);
  });

  it("is a 404 when the file is missing, without retrying a 4xx", async () => {
    let n = 0;
    const { fetcher } = fakeFetch(monoOnly, route(`${MONO}/track/5`, () => (n++, new Response(null, { status: 404 }))));
    const { status } = await get(app(fetcher), "/stream/mono:5:0");
    expect(status).toBe(404);
    expect(n).toBe(1);
  });

  it("decodes a Tidal BTS FLAC manifest, waiting out a busy instance", async () => {
    let busy = true;
    const { fetcher } = fakeFetch(
      publishedList([{ type: "hifi-api", base: HIFI }]),
      route(`${HIFI}/track/?id=99&quality=HI_RES_LOSSLESS`, () => {
        if (busy) return (busy = false), new Response(null, { status: 202 });
        return jsonRes({
          data: {
            manifestMimeType: "application/vnd.tidal.bts",
            manifest: btsManifest("https://cdn/x.flac", "flac"),
            sampleRate: 96000,
            bitDepth: 24,
          },
        });
      }),
    );
    const { status, body } = await get(app(fetcher), "/stream/tidal:99");
    expect(status).toBe(200);
    expect(body).toMatchObject({ url: "https://cdn/x.flac", codec: "flac", sampleRate: 96000, bitDepth: 24 });
  });

  it("moves to the next instance when one is blocked", async () => {
    const ok = jsonRes({
      data: { manifestMimeType: "application/vnd.tidal.bts", manifest: btsManifest("https://cdn/y.flac", "flac") },
    });
    const { fetcher } = fakeFetch(
      publishedList([
        { type: "hifi-api", base: HIFI },
        { type: "hifi-api", base: HIFI2 },
      ]),
      route(`${HIFI}/track/`, () => new Response(null, { status: 403 })),
      route(`${HIFI2}/track/?id=99&quality=LOSSLESS`, () => ok),
      route(`${HIFI2}/track/`, () => jsonRes({ detail: "blocked" })),
    );
    const { body } = await get(app(fetcher), "/stream/tidal:99");
    expect(body.url).toBe("https://cdn/y.flac");
  });

  it("refuses unknown ids and capped requests", async () => {
    const handle = app(fakeFetch(monoOnly).fetcher);
    expect((await get(handle, "/stream/spotify:1")).status).toBe(404);
    expect((await get(handle, "/stream/noprefix")).status).toBe(404);
    expect((await get(handle, "/stream/mono:1:0?quality=HIGH")).status).toBe(404);
  });
});

describe("decodeStream", () => {
  it("skips DASH, AAC and garbage", () => {
    expect(decodeStream({ manifestMimeType: "application/dash+xml", manifest: "x" })).toBeNull();
    expect(
      decodeStream({ manifestMimeType: "application/vnd.tidal.bts", manifest: btsManifest("https://cdn/a.m4a", "mp4a.40.2") }),
    ).toBeNull();
    expect(decodeStream({ manifestMimeType: "application/vnd.tidal.bts", manifest: "%%%" })).toBeNull();
  });
});

describe("flacStream", () => {
  it("says CD quality for a CD-sized file and stays silent when unsure", () => {
    expect(flacStream("u", 10_000_000, 100_000)).toMatchObject({ sampleRate: 44100, bitDepth: 16 });
    expect(flacStream("u", 20_000_000, 100_000)).toMatchObject({ sampleRate: undefined, bitDepth: undefined });
    expect(flacStream("u", 0, 0)).toMatchObject({ sampleRate: 44100, bitrate: undefined });
  });
});

describe("queriesFor", () => {
  it("dedupes and drops blanks", () => {
    const q = (s: string) => queriesFor(new URLSearchParams(s));
    expect(q("q=a b&title=a&artist=b")).toEqual(["a b", "a"]);
    expect(q("title=t&artist=r")).toEqual(["t r", "t"]);
    expect(q("q=")).toEqual([]);
  });
});

describe("SourceList", () => {
  it("uses the published list, then keeps it for an hour", async () => {
    let now = 0;
    const { fetcher, calls } = fakeFetch(publishedList([{ type: "monochrome", base: "https://new.host/" }]));
    const list = new SourceList(fetcher, () => now);
    expect(await list.basesFor("monochrome")).toEqual(["https://new.host"]);
    now = LIST_TTL_MS - 1;
    await list.resolve();
    expect(calls).toHaveLength(1);
    now = LIST_TTL_MS + 1;
    await list.resolve();
    expect(calls).toHaveLength(2);
  });

  it("falls back to the defaults when GitHub is unreachable, and retries next time", async () => {
    const { fetcher, calls } = fakeFetch();
    const list = new SourceList(fetcher);
    expect(await list.resolve()).toEqual(DEFAULT_SOURCES);
    await list.resolve();
    expect(calls).toHaveLength(2);
  });

  it("drops unknown types, bad URLs and duplicates", () => {
    expect(
      clean([
        { type: "qobuz" as any, base: "https://q" },
        { type: "monochrome", base: "ftp://x" },
        { type: "monochrome", base: "https://m/" },
        { type: "monochrome", base: "https://m" },
      ]),
    ).toEqual([{ type: "monochrome", base: "https://m" }]);
  });

  it("does not add the defaults to a published list", async () => {
    const list = new SourceList(fakeFetch(monoOnly).fetcher);
    expect(await list.resolve()).toEqual([{ type: "monochrome", base: MONO }]);
  });

  it("skips a host that failed, until the penalty expires", async () => {
    let now = 0;
    const list = new SourceList(fakeFetch(monoOnly).fetcher, () => now);
    list.markDown(MONO);
    expect(await list.basesFor("monochrome")).toEqual([]);
    now = DOWN_FOR_MS + 1;
    expect(await list.basesFor("monochrome")).toEqual([MONO]);
  });
});

describe("a dead source", () => {
  it("is asked once, not once per query and per track", async () => {
    const { fetcher, calls } = fakeFetch(
      monoOnly,
      route(`${MONO}/`, () => new Response("error code: 522", { status: 522 })),
    );
    const handle = app(fetcher);
    for (const track of ["a", "b", "c"]) {
      const { body } = await get(handle, `/search?q=${track}%20x&title=${track}&artist=x`);
      expect(body.tracks).toEqual([]);
    }
    expect(calls.filter((c) => c.includes(MONO))).toHaveLength(1);
  });
});
