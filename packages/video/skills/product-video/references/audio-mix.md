# Audio mix

Levels are relative to the voice, then the whole mix is measured. If you set music by vibe and never measure, the voice will lose.

## Targets while the voice is speaking

| Element       | Level against the voice                                                                       |
| ------------- | --------------------------------------------------------------------------------------------- |
| Music         | **-16 to -22 dB** under the voice                                                             |
| Sound effects | **-8 to -14 dB** under the voice, unless the effect is the event and the voice has left a gap |
| Room tone     | under both, felt only when you mute everything else                                           |

Effects that are the punchline, in a gap with no words, can sit up with the voice for that hit. They return to the range above as soon as the next word starts.

## Ducking

When the voice is present, drop the music by about **-12 dB** from its already-under-voice bed.

- **Attack 0.2 seconds.** The dip starts as the word starts. A zero attack clicks.
- **Release 0.8 seconds.** The music returns after the phrase, not between every syllable.

Ducking is sidechain in spirit: the voice is the key. You can automate the same curve by hand on the beat map if the renderer has no sidechain. The curve matters more than the plugin name.

Do not duck sound effects that are meant to hit on a word. Duck the bed. Let the click speak.

## Loudness of the finished mix

For the web file:

- Integrated loudness around **-14 LUFS**.
- True peak no hotter than **-1 dBTP**.

`audio_waveform`, and fframes `audio analyze --waveform`, report integrated loudness and peak. If the peak is at 0 dBFS or the waveform is a solid bar, you are clipping. Turn the master down before you turn the voice up. Clipping is not loudness, and it is not a style, including for `--tone unhinged`.

If the integrated number is far below -14 LUFS, raise the master until the peak is still at or under -1 dBTP. If you cannot get there without crossing -1 dBTP, the mix is too dynamic for a short web film: tame the loudest effect, do not add a limiter you have not listened to.

## Order of work

1. Voice at a comfortable level, not already crushed.
2. Music and effects against that voice, using the table.
3. Duck the music under the phrases.
4. Measure the mix. Adjust the master to -14 LUFS and -1 dBTP.
5. Look at the waveform. A phrase that disappears into the music is a duck you missed, not a reason to shout the line.
