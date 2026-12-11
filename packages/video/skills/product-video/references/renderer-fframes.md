# fframes

fframes is the default renderer. The film is a project you build and check from the command line. This file is the setup and the QA map. It is not the API manual. Do not restate composition syntax here.

## Setup

Install the CLI, then scaffold a project:

```sh
cargo install --locked cargo-fframes
cargo fframes new <name>
```

For the language of scenes, timelines, and drawing, install the upstream skill and follow it:

```sh
npx skills add https://fframes.studio
```

The skill to read is `fframes-video`. If that skill and this file disagree about a flag, the upstream skill wins on API syntax. This file wins on the order of checks below.

`/video-doctor` looks for `cargo` and `cargo fframes`. A missing install is a stop, not a prompt to invent a different toolchain.

## Commands

Run these inside the video project. The form is `cargo run --release -- <command>`. There is no render tool in `@nicknisi/pi-video`. The render line is already a one-liner.

| Command                    | What you are checking                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `timeline`                 | Scene order, durations, and which audio tracks exist. Compare it to the beat map.                                                        |
| `inspect`                  | Missing media, overflow, and other frame errors. Fix errors before you trust a picture.                                                  |
| `inspect --pops`           | Something that appears, vanishes, or jumps in a single frame. Run this before the final render.                                          |
| `strip`                    | A labelled contact sheet of the cut. This is the fast look at rhythm. `strip` on one scene is enough when that scene is all you changed. |
| `frame`                    | One full-size frame when type, alignment, or a small detail needs a close look.                                                          |
| `onion`                    | Several frames blended, so you can see whether a move eases or teleports.                                                                |
| `audio analyze --waveform` | Loudness, peaks, silence, and a waveform of the mix.                                                                                     |
| `preview`                  | Real-time playback with audio, for a person to watch.                                                                                    |
| `render --draft`           | A faster, lower-resolution sample of a range. This is for the iteration loop.                                                            |
| `render`                   | The final file, after the QA list.                                                                                                       |

## When you only have a file

Inside the project, prefer `strip` and `audio analyze --waveform`. They know the timeline.

`contact_sheet` and `audio_waveform` in this package are the same kind of look for a finished mp4 or a stray audio file, and they are the primary checks when the renderer is Hyperframes. Use them on an fframes export when you are judging the file a viewer will actually get.
