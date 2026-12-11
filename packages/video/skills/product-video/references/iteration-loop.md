# Iteration loop

Plan, build, look, fix, then look again. A render you have not seen is a rumor.

## The loop

1. **Plan.** The brief, the beat map, and the chosen storyboard are the plan. If you are changing a scene's job, change the plan first.
2. **Build** the smallest range that includes the change. A full render on every tweak hides the thing you meant to see.
3. **Inspect.**
   - In an fframes project: `inspect`, `strip` or a single `frame`, and `audio analyze --waveform`. The command list is in `renderer-fframes.md`.
   - On a Hyperframes mp4, or on any other video file: `contact_sheet` and `audio_waveform`. Pass `cues` at the word times you care about.
   - On an audio-only file (voice, mix, or effects): `audio_waveform` only. `contact_sheet` needs a video stream and will fail on an mp3.
   - fframes also has `strip` for the picture and `audio analyze --waveform` for the mix. Use those inside an fframes project. Use this package's tools when what you have is a file.
4. **Critique what you see.** Open the PNG the tool returned. Say what is wrong in the picture: a late hook, two motions, type in the margin, a hit that misses the word. "Looks good" is not a critique.
5. **Fix timing and craft** using `pacing.md`, `spellbook.md`, and `audio-mix.md`. Do not add a new idea in the same pass as a timing repair.
6. **Check pops, then render.** In fframes, `inspect --pops` before the final `render`. Elsewhere, scrub the contact sheet for a frame where something appears, vanishes, or jumps. Draft renders (`render --draft`, or a short Hyperframes render of the changed range) are for this loop. The final file is step 6 of the skill, after the QA list.

## Generative clips

A generated video clip is a last resort. Code-rendered type, UI, and shapes stay sharp, match the product, and hit the frame you asked for. A generated clip brings its own timing, its own fake details, and a look you cannot nudge by 50 ms.

Use one only when the brief has a real photograph or a real moment that code cannot draw, and you already have the file. Do not generate a fake product, a fake screen, or a fake customer to fill a hole. If the shot is a diagram or an interface, build it in the renderer.

## When to stop the loop

Stop when a fresh contact sheet and a fresh waveform agree with the beat map, and you can name no remaining late entrance, missed hit, or unreadable line. Then go to the QA list. Another vague pass will sand the timing back toward the defaults.
