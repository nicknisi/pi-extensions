# QA checklist

Answer each line from the contact sheet, the waveform, and the frames, not from memory of what you meant to build. A "no" goes back to the iteration loop. Do not final-render past a "no".

## Anti-slop

- The frame is not a generic gradient with three equal cards and a centered headline that could belong to any product.
- The product on screen is the real product, or a diagram you drew from real structure. It is not a generated fake UI.
- No invented metric, quote, logo, or customer.
- One focal motion per scene. You can point at it.
- Defaults are gone: no one second fade, no linear entrance, no hold that outlasts the line plus its one second buffer.
- `--tone unhinged` still has readable type and a true takeaway. The chaos is the design, not a filter left on.

## Type and frame

- Type sits inside the safe area. Nothing important touches the edge.
- Line length can be read at the delivery size. Phone frames get fewer words, not smaller type.
- If there is narration, captions match the VTT, which matches the timestamp JSON. A silent film has no caption file to check.
- Contrast holds on the real background, including on a bright product shot.

## Sound

- No click or pop at a cut. Digital silence between phrases is covered by room tone or music, unless the silence is the button.
- The waveform is not a flat shaved bar. Peak is at or under -1 dBTP. Integrated loudness is near -14 LUFS.
- Music sits -16 to -22 dB under the voice, and ducks about -12 dB while the voice speaks.
- Effects sit on their words, 0 to 50 ms after the picture, not before.

## Hook and sync

- By 1.5 seconds the film has started the takeaway, not a logo hold.
- You can point at three word times on the waveform and see the picture land with them.
- The last hold is the takeaway, long enough to read, not a new idea.

## Render

- fframes: `inspect` is clean, and `inspect --pops` has been run. Pops are fixed or consciously kept and named.
- Hyperframes or any other mp4: a contact sheet is not enough to clear one-frame pops, because it samples at most 64 frames. Step the changed range, or use a frame-by-frame pass, and name any pop you keep.
- The file you hand over is the final render, at the brief's aspect and duration, not a draft.
