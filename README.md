# Lossless Sources — BitChord addon

An **addon** for [BitChord](https://github.com/kushagrasinghx/BitChord) that
answers one question per track — *where can I stream this losslessly?* — with
FLAC from public sources. It is the BitChord sibling of
[spotube-plugin-lossless-sources](https://github.com/kipavy/spotube-plugin-lossless-sources),
and uses the same sources, from the same self-updating list.

**It asks you for nothing.** No account, no login, no API key, no settings.

## Install

An addon is a small web service, so it has to run somewhere first. One click
puts your own copy on Cloudflare Workers' free plan:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kipavy/bitchord-addon-lossless-sources)

Then, in BitChord: **Settings → Sources → add an addon**, and paste your
Worker's URL (`https://lossless-sources.<your-subdomain>.workers.dev`).
Prefer the command line? See [Run your own](#run-your-own).

BitChord asks addons before its built-in sources, so a track this addon finds
plays as FLAC; a track it does not find falls through to BitChord's next source
(YouTube Music) as usual.

> [!NOTE]
> Lossless only. When BitChord caps quality for the current network (a lower
> ceiling on mobile data), it asks addons for `HIGH` or `LOW`; this addon then
> answers nothing, so the cap is respected and the next source plays.

## What it can actually play

| Source | What is in it | Order |
|--------|---------------|-------|
| **Monochrome** | The mainstream catalogue in FLAC, 16-bit/44.1 kHz up to 24-bit/96 kHz, served from Monochrome's own servers | first |
| **hifi-api instances** | Tidal, via community instances — most are blocked by Tidal at the moment | second |

The first source that returns any result answers the search, and BitChord picks
the right row itself (title, artist and length). Before a row plays, BitChord
asks `/stream`, and the addon checks the file really answers — a HEAD for
Monochrome, a manifest walk across instances for hifi-api — so a source that
has the track but serves nothing is a clean miss, not a silent failure.

Monochrome is one operator's free service and goes down from time to time.
When it does, searches still answer (empty, within ~10 s) and BitChord plays
from YouTube Music until it is back.

## Where the source list comes from

The addon reads [`sources.json`](https://github.com/kipavy/spotube-plugin-lossless-sources/blob/main/sources.json)
from the Spotube plugin's repository, where a scheduled probe keeps only the
hosts that served a real, decodable stream, and discovers new ones (uptime
trackers, Monochrome's own client source). The list is reused for an hour; if
GitHub is unreachable the last good list is kept, and the bundled defaults are
the last resort. To have a source considered, open an issue on that repository.

## Protocol

| Endpoint | Answer |
|----------|--------|
| `GET /manifest.json` | `{ id, name, version, resources: ["search", "stream"] }` |
| `GET /search?q=&title=&artist=&quality=` | `{ tracks: [{ id, title, artist, album?, duration (s), artworkURL?, format, audioQuality }] }` — tries `q`, then `title artist`, then `title` |
| `GET /stream/{id}?quality=` | `{ url, format, codec, container, manifest, quality, sampleRate?, bitDepth?, bitrate? }`, or `404` when nothing lossless is available |

Ids are `mono:<id>:<duration ms>` (the length lets `/stream` tell CD from
Hi-Res by the file's average bitrate) and `tidal:<id>`. The audio itself goes
straight from the source to the phone; the Worker only answers JSON.

## Run your own

```sh
npm install
npm test
npx wrangler login
npm run deploy
```

`deploy` prints the Worker's URL; that is what goes into BitChord. It fits comfortably in Cloudflare's free Workers plan. To use your own source
list, point `REMOTE_URL` in [`src/sources.ts`](src/sources.ts) at your copy.

## License

MIT
