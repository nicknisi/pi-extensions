# @nicknisi/pi-video

Tools and a user-invoked skill for short product, launch, and explainer films.

The extension does four jobs, and it leaves rendering to the renderer you already run:

- `elevenlabs_tts` calls ElevenLabs for speech with word-level times, and writes an mp3, a timestamp JSON file, and a VTT caption file.
- `elevenlabs_sfx` calls ElevenLabs for a sound effect and writes an mp3.
- `audio_waveform` uses ffmpeg to draw a waveform, a loudness strip, and a timestamp grid so you can see energy, pauses, and whether a hit lines up.
- `contact_sheet` uses ffmpeg to draw a labelled frame grid from a video file.
- `/video-doctor` reports whether ffmpeg, cargo-fframes, hyperframes, Node, and an ElevenLabs key are available. It never prints the key.

The bundled `product-video` skill is the procedure for making the film: brief, sound first, storyboard, build, inspect, QA. It defaults to [fframes](https://fframes.studio) and treats Hyperframes as an option. There is no `render_video` tool. `cargo run --release -- render` and `npx hyperframes render` are already the render commands.

## Install

```sh
pi install npm:@nicknisi/pi-video
```

From a checkout of this repo:

```sh
pi install ./packages/video
```

Pi loads `index.ts` through its extension manifest. Node consumers use the `dist` export. `@earendil-works/pi-coding-agent` and `typebox` are peer dependencies provided by the Pi host. `@nicknisi/pi-shared` is a normal dependency.

The package also ships a skill. The manifest entry `"skills": ["./skills"]` loads `skills/product-video`. Invoke it with `/skill:product-video`. It is marked `disable-model-invocation`, so it does not run unless you ask.

## Prerequisites

| Tool                    | Used by                                           | Install                                                                                                                        |
| ----------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| ffmpeg and ffprobe      | `audio_waveform`, `contact_sheet`                 | macOS: `brew install ffmpeg`. Debian/Ubuntu: `sudo apt install ffmpeg`.                                                        |
| A drawtext font         | Timestamp labels on those PNGs                    | DejaVu Sans, Liberation Sans, or Arial. The waveform and bars still render if none is found. The numbers are in the tool text. |
| ElevenLabs API key      | `elevenlabs_tts`, `elevenlabs_sfx`                | `ELEVENLABS_API_KEY`, or `apiKey` in the config file below.                                                                    |
| Cargo and cargo-fframes | The skill's default renderer, and `/video-doctor` | `cargo install --locked cargo-fframes`, then `cargo fframes new <name>`.                                                       |
| Node and hyperframes    | The skill's optional renderer                     | `npm install -g hyperframes`, or `npx hyperframes` inside a project that depends on it.                                        |

`/video-doctor` prints a line for each of these and an install hint for anything missing.

## Tools

All four tools register with `exposure: "deferred"` (pi ≥ 0.99). When Pi's built-in `tool_search` is active they stay out of the system prompt until the model asks for them. Without `tool_search`, the extension declares them on `session_start` via `declareUnlessSearchable`. Older Pi ignores `exposure`. Each tool sets `annotations` for permission checks. Speech and sound effects are marked open-world because they call the network. The ffmpeg tools are not.

ffmpeg tools run `sequential` so two inspections do not fight over CPU. Speech and sound effects may run in parallel. Identical in-flight speech or sound requests share one network call.

### elevenlabs_tts

`POST /v1/text-to-speech/{voice}/with-timestamps`. The response audio is mp3 (`mp3_44100_128`). Character alignment is grouped into words. The JSON file is word-level. The VTT file groups those words into short cues (a pause, a sentence, or a full line), which is what you burn in as captions.

| Parameter    | Required | Default                                              | Meaning                                                                                   |
| ------------ | -------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `text`       | Yes      |                                                      | Spoken words, 1–5000 characters.                                                          |
| `voice`      | No       | `voiceId` from config, else `21m00Tcm4TlvDq8ikWAM`   | ElevenLabs voice id. Letters, digits, `_`, `-`.                                           |
| `model`      | No       | `modelId` from config, else `eleven_multilingual_v2` | Model id.                                                                                 |
| `stability`  | No       | `0.5`                                                | 0–1, sent as `voice_settings.stability`.                                                  |
| `similarity` | No       | `0.75`                                               | 0–1, sent as `voice_settings.similarity_boost`.                                           |
| `output`     | No       | The cache path                                       | `.mp3` path. A missing extension becomes `.mp3`. Word JSON and VTT are written beside it. |

```json
{ "text": "Export the cut.", "voice": "21m00Tcm4TlvDq8ikWAM", "output": "vo.mp3" }
```

The result text lists the three paths, the word count, and the duration of the last word. `details` repeats that as structured fields: `audioPath`, `timestampsPath`, `captionsPath`, `cached`, `wordCount`, `durationSeconds`, `alignment` (`word` or `missing`).

Word file:

```json
{ "words": [{ "word": "Export", "start": 0, "end": 0.42 }] }
```

### elevenlabs_sfx

`POST /v1/sound-generation`. The body field is `text` (the sound prompt). Optional `duration_seconds` and `prompt_influence` are sent only when you set them. A binary mp3 body is the usual response. A JSON body with `audio_base64` is accepted too.

| Parameter         | Required | Default                                            | Meaning                                        |
| ----------------- | -------- | -------------------------------------------------- | ---------------------------------------------- |
| `prompt`          | Yes      |                                                    | The sound, not spoken copy. 1–1000 characters. |
| `duration`        | No       | Service chooses                                    | Seconds, 0.5–30.                               |
| `promptInfluence` | No       | Service default                                    | 0–1. Sent as `prompt_influence`.               |
| `model`           | No       | `sfxModelId` from config, else the service default | Model id.                                      |
| `output`          | No       | The cache path                                     | `.mp3` path.                                   |

```json
{ "prompt": "soft mechanical click", "duration": 0.6, "promptInfluence": 0.4 }
```

### audio_waveform

ffmpeg draws one PNG:

- A mono peak waveform across the top.
- Vertical grid lines labelled in seconds.
- Optional cue markers (cuts, hits, word pauses) in a second color.
- A strip of short-term RMS bars under the wave. Quiet, medium, and hot bars use different colors.
- Integrated loudness, range, and peak, from ffmpeg `ebur128`, drawn when a font exists and always printed in the tool text.

| Parameter | Required | Default                                     | Meaning                                                                                               |
| --------- | -------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `path`    | Yes      |                                             | Audio file, or a video file whose audio stream is used.                                               |
| `cues`    | No       | None                                        | Up to 32 `{ "time": seconds, "label"?: string }` markers. Times past the end of the file are skipped. |
| `output`  | No       | `<basename>.waveform.png` next to the input | PNG path. Must not be the input path.                                                                 |

The tool returns the PNG path in text. When the file is at most 1.2 MB it also returns an `image` content block (`image/png`, base64) so a vision-capable model can see the grid. Larger files are path-only, with the size noted in the text.

`details`: `path`, `durationSeconds`, `integratedLufs`, `rangeLu`, `peakDbfs`, `cueCount`, `inlined`, `labels`.

fframes projects can use `audio analyze --waveform` instead. This tool is the same kind of look for Hyperframes output and for any other file.

### contact_sheet

ffmpeg samples frames across the file, labels each cell with its timestamp when a font exists, and tiles them.

| Parameter | Required | Default                                    | Meaning                                                      |
| --------- | -------- | ------------------------------------------ | ------------------------------------------------------------ |
| `path`    | Yes      |                                            | A file with a video stream.                                  |
| `count`   | No       | `12`                                       | How many frames, 1–64. Wins over `fps`.                      |
| `fps`     | No       |                                            | Frames per second to sample when `count` is omitted. 0.1–30. |
| `columns` | No       | `4`                                        | 1–12.                                                        |
| `size`    | No       | `320`                                      | Cell width in pixels, 120–960. Forced to an even number.     |
| `output`  | No       | `<basename>.contact.png` next to the input | PNG path. Must not be the input path.                        |

The image is inlined under the same 1.2 MB rule as the waveform.

`details`: `path`, `durationSeconds`, `frames`, `columns`, `rows`, `cellWidth`, `intervalSeconds`, `inlined`, `labels`.

fframes projects can use `strip` instead.

### /video-doctor

```text
/video-doctor
```

One block, notified to the UI. Each row is `ok`, `missing`, or `error`, plus the first line of the tool's version output and an install hint when something is missing. `cargo fframes --version` is tried first. If that flag is rejected but `cargo fframes --help` works, the CLI counts as installed.

The ElevenLabs row says whether the key is missing, set via `ELEVENLABS_API_KEY`, or set via `video.json`. A `video.json` key overrides the environment variable when both are set. The value is not printed. If a probe's output happens to contain the key, it is replaced with `[redacted]`.

## Config

`~/.pi/agent/configs/video.json`, honoring `PI_CODING_AGENT_DIR` the same way other extensions do. The file is optional. Unknown keys are ignored. A value of the wrong type is an error that does not echo the value, so a key pasted into the wrong field is not copied into the tool error.

```json
{
  "apiKey": "",
  "baseUrl": "https://api.elevenlabs.io",
  "voiceId": "21m00Tcm4TlvDq8ikWAM",
  "modelId": "eleven_multilingual_v2",
  "stability": 0.5,
  "similarity": 0.75,
  "sfxModelId": "",
  "cacheDir": "~/.cache/pi-video"
}
```

| Key          | Default                              | Meaning                                                                                                                                                |
| ------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apiKey`     | Unset. `ELEVENLABS_API_KEY` is used. | When this is a non-empty string it overrides the environment variable. Prefer the environment variable.                                                |
| `baseUrl`    | `https://api.elevenlabs.io`          | HTTPS origin with no path and no userinfo. The key is sent here. Point it only at a host you trust. Redirects are refused so the key is not forwarded. |
| `voiceId`    | `21m00Tcm4TlvDq8ikWAM`               | Default voice id.                                                                                                                                      |
| `modelId`    | `eleven_multilingual_v2`             | Default speech model.                                                                                                                                  |
| `stability`  | `0.5`                                | 0–1.                                                                                                                                                   |
| `similarity` | `0.75`                               | 0–1. Mapped to `similarity_boost`.                                                                                                                     |
| `sfxModelId` | Unset                                | Sent as `model_id` on sound generation when set.                                                                                                       |
| `cacheDir`   | `~/.cache/pi-video`                  | `~/` is expanded. A relative path is resolved from the home directory.                                                                                 |

An empty string is treated as unset. Delete `~/.cache/pi-video` to purge generated audio.

## Cache

Speech and sound effects are cached by a SHA-256 of the request, not of the output path. Speech hash inputs are the text, voice, model, stability, similarity, mp3 format, and base URL. Sound-effect hash inputs are the prompt, duration (or null), prompt influence (or null), model (or null), format, and base URL. The API key is not part of the hash and is not written into the cache.

```text
~/.cache/pi-video/tts/<hash>.mp3
~/.cache/pi-video/tts/<hash>.timestamps.json
~/.cache/pi-video/tts/<hash>.vtt
~/.cache/pi-video/sfx/<hash>.mp3
```

A hit is reused only when the files are present and non-empty and the sidecars still parse. A different `output` path copies from that cache. Two concurrent calls for the same hash share one request.

## Skill

`skills/product-video/` is a progressive skill. `SKILL.md` is the laws, the flags, and the gates. Each step tells you which file under `references/` to read:

| File                      | When                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `step-1-brief.md`         | Audience, aspect, one takeaway, real assets only, tone dial.                                          |
| `step-2-sound-first.md`   | Beat map, voice, captions, effects pinned to word times.                                              |
| `step-3-storyboard.md`    | Three concepts, then one focal motion per scene.                                                      |
| `tone-unhinged.md`        | Required before committing when the tone is unhinged.                                                 |
| `spellbook.md`            | Smash cut, J-cut, L-cut, whip, match cut, hit-stop, Shepard tone, riser, room tone, ducking, springs. |
| `pacing.md`               | 1.5s hook, reading speed, entrance and exit, 0–50 ms hit lag.                                         |
| `audio-mix.md`            | Music, effects, ducking, -14 LUFS, -1 dBTP.                                                           |
| `iteration-loop.md`       | Plan, build, inspect, fix. Generated clips stay rare.                                                 |
| `qa-checklist.md`         | The list that has to pass before the final render.                                                    |
| `renderer-fframes.md`     | Default renderer. QA commands. API syntax stays in the upstream `fframes-video` skill.                |
| `renderer-hyperframes.md` | HTML/CSS/GSAP option. Pair it with `audio_waveform` and `contact_sheet`.                              |

Flags on the invocation: `--renderer fframes|hyperframes`, `--format`, `--duration`, `--voice`, `--tone clean|bold|unhinged`.

## Caveats

- The API key is sent as the `xi-api-key` header. It is not placed on the command line, in cache filenames, or in tool results. Errors from ElevenLabs are redacted. A 401 or 403 does not include the response body.
- `baseUrl` receives that header. Keep it on an origin you mean to trust.
- Output files are overwritten when the path already exists. The source media file is not modified. Passing the input path as `output` is rejected.
- Waveform and contact-sheet labels need ffmpeg `drawtext` and a font on the candidate list (DejaVu, Liberation, Arial, including the usual Linux, macOS, and Windows paths). Without a font the geometry is still drawn and the tool text carries the times and the loudness numbers.
- ffmpeg filter graphs are built in the extension and passed as arguments through `pi.exec`, not through a shell. Timeouts are three minutes for an inspection and 60–90 seconds for a network call. Cancellation uses the tool abort signal.
- Loudness numbers come from ffmpeg `ebur128` and short-window RMS. They are a QA picture, not a broadcast meter you would sign a delivery against without listening.
- The skill defers composition syntax to the upstream fframes and Hyperframes skills. This package does not vendor those CLIs or those docs.
- Pi's tool result images are base64 `image` blocks. Hosts that strip images still get the file path.

## Development

From the monorepo root:

```sh
pnpm exec vitest run packages/video
pnpm typecheck
pnpm lint
pnpm format:check
```

Network and ffmpeg are mocked in unit tests. One inspection test runs real ffmpeg and ffprobe when both are on `PATH`, and skips otherwise. Tests point `PI_CODING_AGENT_DIR` at a temp directory so they do not read `~/.pi/agent/configs/video.json` or write `~/.cache/pi-video`.
