# @nicknisi/pi-video

## 0.2.5

### Patch Changes

- Updated dependencies [8e4c252]
  - @nicknisi/pi-shared@0.18.1

## 0.2.4

### Patch Changes

- 33c39b3: Load faster in pi: relative imports now name the real `.ts` files, so pi's extension loader no longer probes about 150 missing paths for each import. The compiled `dist/` output still uses `.js`.
- Updated dependencies [37fab68]
- Updated dependencies [75eec04]
- Updated dependencies [33c39b3]
  - @nicknisi/pi-shared@0.18.0

## 0.2.3

### Patch Changes

- f977787: Expose lightweight shared helpers through subpath exports so extensions that only use those helpers no longer load the subagent and workflow runtimes.
- Updated dependencies [f977787]
  - @nicknisi/pi-shared@0.17.0

## 0.2.2

### Patch Changes

- Updated dependencies [8cf06f5]
  - @nicknisi/pi-shared@0.16.0

## 0.2.1

### Patch Changes

- Updated dependencies [ad1670e]
  - @nicknisi/pi-shared@0.15.0

## 0.2.0

### Minor Changes

- 5fc5c62: Add `@nicknisi/pi-video`: ElevenLabs speech with word timestamps and VTT captions, ElevenLabs sound effects, ffmpeg waveform and contact-sheet inspection, a `/video-doctor` command, and the user-invoked `product-video` skill.

  Speech and sound effects are cached by a hash of the request under `~/.cache/pi-video` (or `cacheDir` in `~/.pi/agent/configs/video.json`). The ElevenLabs key is read from `ELEVENLABS_API_KEY` unless `apiKey` is set in that file, and it is never printed. The skill defaults to the fframes renderer, with Hyperframes as an option, and includes a `clean` / `bold` / `unhinged` tone dial.
