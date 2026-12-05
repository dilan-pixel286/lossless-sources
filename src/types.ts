/** A search row in the shape BitChord's addon client reads. */
export interface AddonTrack {
  id: string;
  title: string;
  artist: string;
  album?: string;
  /** Seconds. */
  duration?: number;
  artworkURL?: string;
  format: string;
  audioQuality: string;
}

/** A /stream answer. Only `url` is required; the rest tells the player what it is. */
export interface AddonStream {
  url: string;
  format: string;
  codec: string;
  container: string;
  manifest: "none";
  quality: string;
  sampleRate?: number;
  bitDepth?: number;
  bitrate?: number;
}

export interface TrackSource {
  /** Prefix of every id this source hands out, e.g. `mono` in `mono:123:240000`. */
  readonly prefix: string;
  search(queries: string[]): Promise<AddonTrack[]>;
  stream(ref: string): Promise<AddonStream | null>;
}
