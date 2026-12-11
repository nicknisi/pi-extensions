# Step 2 — Sound first

Picture is cut to sound. If you design the frames first, the edit will sit on default timing and the voice will be dubbed on afterwards. That film feels late even when the animation is polished.

## Pick music and voice before frames

Choose the bed and the voice as a pair.

- Music sets the grid: tempo, where the downbeats are, and whether the piece breathes or drives.
- Voice is the melody. It should be writable for the ear: short clauses, concrete nouns, no slide titles read aloud.
- If the film is silent on purpose, say so in the brief and still build a hit map for the sound effects. Silence with no map becomes a shrug.

Write the voiceover to the takeaway. At about three words a second, plus a one second buffer on screen, a line has a cost in time. See `pacing.md`. Cut copy until it fits the duration with air left for the hook and the end hold.

## Beat and phrase map

Write a map before you generate audio. One row per phrase:

| Time    | Heard                            | Picture job                   | Hit                            |
| ------- | -------------------------------- | ----------------------------- | ------------------------------ |
| 0.0–1.5 | hook line or a hit with no words | the thing the viewer must get | downbeat                       |
| …       | next clause                      | one focal motion              | word or bar                    |
| end     | last word or a button            | hold on the takeaway          | cut to silence or a button hit |

"Picture job" can be a verb ("logo lands", "cursor clicks export"). It is not a layout. You do not know the layout yet.

Mark bars if there is music. Mark phrase ends from the script. Leave the exact word times blank until the voice file exists. Then fill them from the timestamp JSON. Do not guess word times by counting syllables once you have the file.

## Generate in this order

1. **Voice.** `elevenlabs_tts` with the spoken text, the brief's `--voice` when one was given, and optional `stability` / `similarity`. The tool writes an mp3, a word-level JSON file (`{ "words": [{ "word", "start", "end" }] }`), and a VTT caption file. The VTT groups words into readable cues. The JSON is what you pin cuts and effects to.
2. **Captions.** Use the VTT. Do not retype the script into captions. If a word is wrong, change the script and generate again so the times move with the words.
3. **Sound effects.** `elevenlabs_sfx` with a sound prompt (not the spoken line), optional `duration` from 0.5 to 30 seconds, and optional `promptInfluence`. Place each effect on a word start or a bar from the map. The effect's audible hit sits 0 to 50 ms after the visual event, not before it. See `pacing.md` and `audio-mix.md`.

Read the waveform before you call the sound finished. `audio_waveform` takes the voice or the mix and optional `cues` at the phrase times. Look at the gaps. A pause you did not write is either a breath you should cut on, or a generation glitch you should redo.

## Gate

Do not start the storyboard until:

- The beat and phrase map exists.
- If the film has narration: the map is filled with real word times from the JSON, the VTT matches those words, effects are pinned to those words, and you have looked at a waveform of the voice.
- If the brief is silent: the map is bars and effects, and you have looked at a waveform of the mix. There is no voice file and no VTT to wait on.
