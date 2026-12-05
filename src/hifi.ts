import { type Fetcher, getJson, sleep, tryFetch } from "./http";
import type { SourceList } from "./sources";
import type { AddonStream, AddonTrack, TrackSource } from "./types";

/** Lossless only: an AAC answer is a lower-tier account and is not what this addon is for. */
export const QUALITIES = ["HI_RES_LOSSLESS", "LOSSLESS"];

const DOWN = Symbol("down");

/**
 * Tidal through any hifi-api compatible instance. Instances are interchangeable,
 * each with its own Tidal account, so a blocked one only costs a fallback.
 * Catalogue reads need no account, which is why an instance can search fine
 * while serving no audio — only /track/ proves it works.
 *
 * - `GET /search/?s=&limit=` -> `{ data: { items: [{ id, title, duration (s), artist, artists, album }] } }`
 * - `GET /track/?id=&quality=` -> `{ data: { manifestMimeType, manifest (base64), sampleRate, bitDepth } }`
 */
export class HifiApi implements TrackSource {
  readonly prefix = "tidal";

  constructor(
    private readonly fetcher: Fetcher,
    private readonly sources: SourceList,
    private readonly retryDelaysMs: number[] = [2_000, 4_000],
  ) {}

  async search(queries: string[]): Promise<AddonTrack[]> {
    for (const query of queries) {
      for (const base of await this.sources.basesFor("hifi-api")) {
        const payload = await getJson(this.fetcher, `${base}/search/?s=${encodeURIComponent(query)}&limit=20`);
        const items = payload?.data?.items;
        if (!Array.isArray(items)) {
          await this.sources.markDown(base);
          continue;
        }
        const rows = items.map((item) => this.row(item)).filter((r): r is AddonTrack => r !== null);
        if (rows.length > 0) return rows;
        break;
      }
    }
    return [];
  }

  private row(item: any): AddonTrack | null {
    const id = item?.id;
    if (id === undefined || id === null || String(id) === "") return null;
    const duration = Number(item.duration) || 0;
    return {
      id: `${this.prefix}:${id}`,
      title: String(item.title ?? ""),
      artist: creditsOf(item).join(", "),
      album: typeof item.album?.title === "string" ? item.album.title : undefined,
      duration: duration > 0 ? duration : undefined,
      artworkURL: coverUrl(item.album?.cover),
      format: "flac",
      audioQuality: String(item.audioQuality ?? "LOSSLESS"),
    };
  }

  async stream(ref: string): Promise<AddonStream | null> {
    if (!ref) return null;
    for (const base of await this.sources.basesFor("hifi-api")) {
      for (const quality of QUALITIES) {
        const stream = await this.fetchQuality(base, ref, quality);
        if (stream === DOWN) {
          await this.sources.markDown(base);
          break;
        }
        if (stream) return stream;
      }
    }
    return null;
  }

  /**
   * 202 means every account on the instance is busy, worth waiting out. No
   * answer, 403 (blocked account), 429 or 5xx is the instance itself failing, and
   * no other quality will fare better there.
   */
  private async fetchQuality(base: string, ref: string, quality: string): Promise<AddonStream | null | typeof DOWN> {
    const url = `${base}/track/?id=${encodeURIComponent(ref)}&quality=${quality}`;
    for (let attempt = 0; ; attempt++) {
      const res = await tryFetch(this.fetcher, url, { headers: { Accept: "application/json" } });
      if (!res) return DOWN;
      if (res.status === 202 && attempt < this.retryDelaysMs.length) {
        await sleep(this.retryDelaysMs[attempt]);
        continue;
      }
      if (res.status === 403 || res.status === 429 || res.status >= 500) return DOWN;
      if (res.status !== 200) return null;
      try {
        const payload: any = await res.json();
        return payload?.detail ? null : decodeStream(payload?.data);
      } catch {
        return null;
      }
    }
  }
}

export function coverUrl(cover: unknown): string | undefined {
  if (typeof cover !== "string" || cover === "") return undefined;
  return `https://resources.tidal.com/images/${cover.replace(/-/g, "/")}/640x640.jpg`;
}

/** Every artist a search result credits, main artist first. */
export function creditsOf(item: any): string[] {
  const names: string[] = [];
  const add = (name: unknown) => {
    if (typeof name === "string" && name.trim() !== "" && !names.includes(name)) names.push(name);
  };
  add(item?.artist?.name);
  if (Array.isArray(item?.artists)) item.artists.forEach((a: any) => add(a?.name));
  return names;
}

/**
 * hifi-api hands back a base64 manifest. The BTS variant decodes to JSON with a
 * direct CDN link; the Hi-Res variant is an inline DASH document with no URL of
 * its own, so it is skipped, as is anything that is not FLAC.
 */
export function decodeStream(data: any): AddonStream | null {
  if (data?.manifestMimeType !== "application/vnd.tidal.bts") return null;
  if (typeof data.manifest !== "string") return null;
  let manifest: any;
  try {
    manifest = JSON.parse(atob(data.manifest));
  } catch {
    return null;
  }
  const url = Array.isArray(manifest?.urls) ? manifest.urls[0] : undefined;
  if (typeof url !== "string" || !url) return null;
  if (!String(manifest.codecs ?? "").toLowerCase().includes("flac")) return null;
  const sampleRate = Number(data.sampleRate) || 44_100;
  const bitDepth = Number(data.bitDepth) || 16;
  return {
    url,
    format: "flac",
    codec: "flac",
    container: "flac",
    manifest: "none",
    quality: bitDepth > 16 || sampleRate > 48_000 ? "Tidal · Hi-Res FLAC" : "Tidal · FLAC",
    sampleRate,
    bitDepth,
  };
}
