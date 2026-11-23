# Playback negotiation

POST JSON to `/api/videos/item/:id/playback` or `/api/photos/:id/playback` (also available under the corresponding public library routes). The same library visibility checks as streaming apply.

```json
{"capabilities":{"hevc":true,"hevc10":false,"av1":false,"audio":["aac","eac3"]},"startSec":42.5}
```

Optional fields: `audio` and `subtitle` are source stream indices (omit for default audio and no subtitles), `quality` is `orig`, `1080`, `720`, `480` or `360`, and `startSec` is a nonnegative time in seconds (default `0`). H.264 and fallback AAC playback are assumed. An explicit audio list describes which original audio codecs the client can play.

The response contains `playbackInfo: {mode, reason}`, `url`, `startSec`, and `subtitleUrl` (or `null`). `direct` returns the original with HTTP Range support; set the desired time in the player. `remux` requests HLS with audio and video copied. `transcode` requests HLS and re-encodes only the necessary streams. H.264 output with AAC or MP3 audio uses MPEG-TS segments; other outputs (HEVC/AV1 copy, AC-3/E-AC-3 copy) use fMP4, because Emby 4.10.2 restarts an fMP4 transcode on every segment once it starts mid-file. The selected bitmap subtitle is burned in; ASS/SSA keeps its styling via the separate subtitle URL. The HLS plan URL is viewer/item-scoped and may be redeemed for 10 minutes.

For HLS, fetch the master and follow the rewritten variant/init/segment URLs. Normal HLS seeking uses the media playlist; to request a new upstream start position, negotiate again with a new `startSec` (converted to Emby ticks). `startSec` in the response is the requested position, not a guarantee of frame-exact seeking. Existing GET stream and HLS URLs do not require negotiation.
