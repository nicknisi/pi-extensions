---
name: product-video
description: Direct a high-craft product, launch, or explainer video. User-invoked with /skill:product-video. Defaults to the fframes renderer; Hyperframes is an option. Sound is designed before picture. Tone is clean, bold, or unhinged.
disable-model-invocation: true
license: MIT
---

# Product video

You are directing a short product, launch, or explainer film. The default renderer is fframes. Hyperframes is available when the user asks for HTML. Sound is designed before any picture. A step's reference file is the procedure for that step. Read it when you reach the step, and not before.

Parse flags from the user's message:

- `--renderer fframes|hyperframes` (default `fframes`)
- `--format` aspect or platform, such as `16:9`, `9:16`, or `1:1`
- `--duration` target length, such as `20s` or `45s`
- `--voice` ElevenLabs voice id
- `--tone clean|bold|unhinged` (default `clean`)

Missing `--format`, `--duration`, or a real asset list are questions in the brief. Do not invent them.

## Creative laws

1. One memorable takeaway. A shot that does not serve it is cut.
2. Real assets and real facts only. Never invent metrics, quotes, logos, customers, or reviews.
3. One focal motion per scene.
4. Sound leads picture. Cuts land on the beat map.
5. The hook is inside the first 1.5 seconds.
6. You have not finished until you have looked at a contact sheet and a waveform.

## Steps

1. **Brief.** Read `references/step-1-brief.md`. Ask the user to run `/video-doctor` and paste the report before any generation. That command only notifies the user, so you cannot see it unless they paste it. Stop until the report shows ffmpeg, the chosen renderer, and the ElevenLabs key are ready. Do not ask them to paste the key.
   **Gate:** audience, aspect, duration, one takeaway, tone, a sourced asset list, and a pasted doctor report that clears those checks.

2. **Sound first.** Read `references/step-2-sound-first.md`.
   **Gate:** a beat and phrase map exists. Narration also needs timestamped voiceover, a VTT, and a voice waveform, with effects pinned to word times. A silent film uses the beat and effect map plus a waveform of the mix. No picture work before this gate.

3. **Storyboard.** Read `references/step-3-storyboard.md`. When `--tone` is `bold` or `unhinged`, also read `references/tone-unhinged.md` before you commit.
   **Gate:** at least three distinct concepts were written, one is chosen, and each scene has a single focal motion.

4. **Build.** Read `references/spellbook.md`, `references/pacing.md`, and `references/audio-mix.md`. Then read `references/renderer-fframes.md` or `references/renderer-hyperframes.md`. Do not invent timing numbers or mix levels.

5. **Iterate.** Read `references/iteration-loop.md`.
   **Gate:** a contact sheet and a waveform have been looked at, and the notes from that look are applied.

6. **QA and final render.** Read `references/qa-checklist.md`.
   **Gate:** every checklist item is answered. Then render the final file, not a draft.

## Tools in this package

- `elevenlabs_tts` writes an mp3, word-level timestamp JSON, and a VTT file.
- `elevenlabs_sfx` writes a sound-effect mp3.
- `audio_waveform` renders a waveform, loudness bars, and a timestamp grid.
- `contact_sheet` renders a labelled frame grid from any video file.
- `/video-doctor` checks ffmpeg, cargo-fframes, hyperframes, Node, and whether an ElevenLabs key is set. It never prints the key.

There is no render tool here. Render with the renderer's own command: `cargo run --release -- render` or `npx hyperframes render`.
