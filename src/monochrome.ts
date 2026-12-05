import { type Fetcher, getJson, sleep, tryFetch } from "./http";
import type { SourceList } from "./sources";
import type { AddonStream, AddonTrack, TrackSource } from "./types";

/** Uncompressed 16-bit/44.1 kHz and 24-bit/44.1 kHz stereo PCM, in bit/s. */
const CD_PCM_BITRATE = 1_411_200;
const HIRES_PCM_BITRATE = 2_116_800;

/**
 * Monochrome's own catalogue: it serves the FLAC files itself, so there is no
 * shared Tidal account to get blocked, and the file URL does not expire.
 *
 * - `GET /search/tracks?q=&limit=` -> `{ tracks: [{ id, title, artistNames, duration (ms), artwork, isrc, playable }] }`
 * - `GET /track/<id>` -> the FLAC file
 */
export class Monochrome implements TrackSource {
  readonly prefix = "mono";

  constructor(
    private readonly fetcher: Fetcher,
    private readonly sources: SourceList,
    private readonly retryDelaysMs: number[] = [1_000, 2_000],
  ) {}

  async search(queries: string[]): Promise<AddonTrack[]> {
    for (const query of queries) {
      // Re-read per query: a host that just failed is not asked again.
      for (const base of await this.sources.basesFor("monochrome")) {
        const payload = await getJson(
          this.fetcher,
          `${base}/search/tracks?q=${encodeURIComponent(query)}&limit=20`,
        );
        const items = payload?.tracks;
        if (!Array.isArray(items)) {
          await this.sources.markDown(base);
          continue;
        }
        const rows = items.map((item) => this.row(item)).filter((r): r is AddonTrack => r !== null);
        if (rows.length > 0) return rows;
        // The host answered and simply has nothing: another host of the same
        // catalogue will not either, so go on to the next query.
        break;
      }
    }
    return [];
  }

  private row(item: any): AddonTrack | null {
    // `playable: false` is a catalogue entry with no file behind it.
    if (item?.playable === false) return null;
    const id = item?.id;
    if (id === undefined || id === null || String(id) === "") return null;
    const durationMs = Number(item.duration) || 0;
    const artists: string[] = Array.isArray(item.artistNames)
      ? item.artistNames.filter((a: unknown) => typeof a === "string" && a.trim() !== "")
      : [];
    return {
      // The length rides in the id so /stream can tell CD from Hi-Res by bitrate.
      id: `${this.prefix}:${id}:${durationMs}`,
      title: String(item.title ?? ""),
      artist: artists.join(", "),
      duration: durationMs > 0 ? Math.round(durationMs / 1000) : undefined,
      artworkURL: typeof item.artwork === "string" && item.artwork ? item.artwork : undefined,
      format: "flac",
      audioQuality: "LOSSLESS",
    };
  }

  /**
   * Checks the file answers before handing it over, since the phone streams the
   * URL itself and a transient 521 there would be a track that silently fails.
   * A HEAD costs no audio. 5xx is retried, 4xx means this host lacks the file.
   */
  async stream(ref: string): Promise<AddonStream | null> {
    const [id, duration] = ref.split(":");
    if (!id) return null;
    const durationMs = Number(duration) || 0;
    for (const base of await this.sources.basesFor("monochrome")) {
      const url = `${base}/track/${id}`;
      for (let attempt = 0; ; attempt++) {
        const res = await tryFetch(this.fetcher, url, { method: "HEAD" });
        const code = res?.status ?? 0;
        if (code === 200 || code === 206) {
          return flacStream(url, Number(res!.headers.get("content-length")) || 0, durationMs);
        }
        if ((code === 0 || code >= 500) && attempt < this.retryDelaysMs.length) {
          await sleep(this.retryDelaysMs[attempt]);
          continue;
        }
        if (code === 0 || code >= 500) await this.sources.markDown(base);
        break;
      }
    }
    return null;
  }
}

/**
 * The host sends no quality fields, so the sample rate is read off the file's
 * real average bitrate, as the least resolution that bitrate implies.
 */
export function flacStream(url: string, sizeBytes: number, durationMs: number): AddonStream {
  const bitrate = sizeBytes > 0 && durationMs > 0 ? Math.round((sizeBytes * 8 * 1000) / durationMs) : 0;
  const hiRes = bitrate > HIRES_PCM_BITRATE;
  return {
    url,
    format: "flac",
    codec: "flac",
    container: "flac",
    manifest: "none",
    quality: hiRes ? "Monochrome · Hi-Res FLAC" : "Monochrome · FLAC",
    sampleRate: hiRes ? 96_000 : bitrate > CD_PCM_BITRATE ? undefined : 44_100,
    bitDepth: hiRes ? 24 : bitrate > CD_PCM_BITRATE ? undefined : 16,
    bitrate: bitrate || undefined,
  };
}
