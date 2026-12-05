import { type Fetcher, getJson } from "./http";
import type { SourceList } from "./sources";
import type { AddonStream, AddonTrack, TrackSource } from "./types";

/**
 * NetEase Cloud Music via music-api.gdstudio.xyz (NeteaseCloudMusicApi gateway).
 * Free FLAC streams with no account required.
 *
 * - `GET /api.php?types=search&source=netease&name=&count=20&pages=1`
 *   → `[{ id, name, artist: string[], album, url_id, pic_id }]`
 * - `GET /api.php?types=url&source=netease&id=&br=999000`
 *   → `{ url, br (kbps), size }`
 */
export class NetEase implements TrackSource {
  readonly prefix = "netease";

  constructor(
    private readonly fetcher: Fetcher,
    private readonly sources: SourceList,
  ) {}

  async search(queries: string[]): Promise<AddonTrack[]> {
    for (const query of queries) {
      for (const base of await this.sources.basesFor("netease")) {
        const items = await getJson(
          this.fetcher,
          `${base}/api.php?types=search&source=netease&name=${encodeURIComponent(query)}&count=20&pages=1`,
        );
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
    const id = item?.url_id ?? item?.id;
    if (id === undefined || id === null || String(id) === "") return null;
    const artists: string = Array.isArray(item.artist)
      ? item.artist.filter((a: unknown) => typeof a === "string" && (a as string).trim() !== "").join(", ")
      : typeof item.artist === "string"
        ? item.artist
        : "";
    // pic_id is encoded in the id so the Worker can serve artwork without an extra API call
    const picId = item?.pic_id ? String(item.pic_id) : "";
    return {
      id: `${this.prefix}:${id}:${picId}`,
      title: String(item.name ?? ""),
      artist: artists,
      album: typeof item.album === "string" && item.album ? item.album : undefined,
      format: "flac",
      audioQuality: "LOSSLESS",
    };
  }

  async stream(ref: string): Promise<AddonStream | null> {
    if (!ref) return null;
    // ref = "{url_id}:{pic_id}" — only url_id is used for the stream call
    const urlId = ref.split(":")[0];
    if (!urlId) return null;
    for (const base of await this.sources.basesFor("netease")) {
      const payload = await getJson(
        this.fetcher,
        `${base}/api.php?types=url&source=netease&id=${encodeURIComponent(urlId)}&br=999000`,
      );
      if (!payload?.url) {
        if (payload === null) await this.sources.markDown(base);
        continue;
      }
      const url = String(payload.url);
      const br = Number(payload.br) || 0; // kbps from CDN
      return {
        url,
        format: "flac",
        codec: "flac",
        container: "flac",
        manifest: "none",
        quality: br >= 2_000 ? "NetEase · Hi-Res FLAC" : "NetEase · FLAC",
        sampleRate: br >= 2_000 ? 96_000 : 44_100,
        bitDepth: br >= 2_000 ? 24 : 16,
        bitrate: br > 0 ? br * 1_000 : undefined,
      };
    }
    return null;
  }
}
