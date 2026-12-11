# Hyperframes

Hyperframes is the option when `--renderer hyperframes` is set. The film is HTML and CSS, animated on a timeline you can seek, often with GSAP. The renderer samples that timeline into a video file. This file is how the package's tools fit that workflow. It is not the syntax manual.

## Syntax lives upstream

Do not copy a second composition guide into this skill. Install the Hyperframes skills and follow them for project layout, timing attributes, and the CLI:

```sh
npx hyperframes skills update
```

If those skills and this file disagree about a flag or a file name, the Hyperframes skills win. This file wins on sound order, mix, pacing, and the inspection tools below.

`/video-doctor` checks `node` and `hyperframes`. Render with:

```sh
npx hyperframes render
```

That line is the render. This package does not wrap it.

## How to build

Keep the same brief, beat map, and storyboard as an fframes film. The picture is DOM and CSS instead of a drawing API.

- One scene, one focal motion, same rule.
- Type, margins, and color are CSS. If a value is doing a job from `spellbook.md` (a spring, a 0.4 second entrance, a smash), set that value. Do not leave the library default.
- Voice and effects are the files from `elevenlabs_tts` and `elevenlabs_sfx`. Their times are the word JSON, not a hand-waved duration.
- Captions are the VTT, timed to those words.

A seekable timeline means every pose is a function of time. Do not depend on a clock that runs only while a page is playing, or two renders of the same project will not match.

## How to look

Hyperframes will not give you fframes `strip` or `audio analyze`. After a render, or whenever you have an mp4 or a mixdown:

- `contact_sheet` on the mp4. Pass `count` or `fps` when the default 12 frames are too coarse for the range you changed.
- `audio_waveform` on the mix or the voice. Pass `cues` at the word times and the effect times.
- Open the PNGs the tools return. The image is the critique, not the path string.

Use a short render while you iterate. The full `npx hyperframes render` is the final, after `qa-checklist.md`.

## What not to import from the web stack

A hover state, a loading spinner, and a transition copied from a website are not a film. The viewer cannot hover. Entrances are 0.3 to 0.6 seconds, exits are 0.2 to 0.3 seconds, and the hook is still inside 1.5 seconds. If a CSS default disagrees, the pacing file wins.
