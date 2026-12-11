# Spellbook

Names for moves. Use the one that does a job. If you cannot say which row of the beat map it serves, do not use it.

## Picture

**Smash cut.** A straight cut with no dissolve, often from calm to loud or from a joke to silence. Land it on a downbeat or a stressed word. Do not ease into it. This is the cut `tone-unhinged.md` uses for the rug-pull.

**Match cut.** Cut between two frames that share a shape, a position, or a direction of movement. Use it to compress time or to say two things are the same thing. The match has to be obvious on a contact sheet. A near-match reads as a continuity error.

**Whip pan.** A very fast pan, with directional blur, used as a transition. Motivate it with a look or a swipe. The landing frame is on the downbeat. A whip that ends in empty space is just a blur.

**Hit-stop.** Freeze, or nearly freeze, for two to four frames on an impact, then continue. Use it on a beat, a UI slam, or the punchline word. The impact sound is on that same frame, then the picture resumes. A hit-stop longer than four frames becomes a pause the viewer did not ask for.

**One focal motion.** Not a transition, a rule. Everything else in the scene holds or moves as one object. Pair with the scene list in `step-3-storyboard.md`.

## Time

**J-cut.** The next shot's sound starts before its picture. Use it to pull the viewer forward, about 8 to 15 frames at 30 fps (roughly a quarter to half a second). The voice or the effect leads. The picture arrives on the word you promised.

**L-cut.** The picture cuts while the previous sound holds. Use it when the reaction matters more than the speaker's face. Hold the audio 8 to 20 frames. Then the new picture's own sound may enter. Do not stack an L-cut and a J-cut on the same join unless you can hear a reason.

## Sound

**Shepard tone.** A tone that seems to rise forever. Use it under a spiral that should not feel allowed to resolve: dread, or a joke about dread. Cut it on a downbeat. Do not park it under the entire film. It sits under the voice, never instead of it.

**Riser and downbeat impact.** A noise or tone climbs into a bar line, then a hit. The visual event lands on the impact, not during the climb. The climb is half a second to two seconds in a short film. The impact itself follows the picture by 0 to 50 ms. See `pacing.md`.

**Room-tone bed.** A low, steady noise under the whole piece so a cut does not drop into digital silence. It stays under music and voice. You fade it only when silence is the point, usually the last hold. Generate it with `elevenlabs_sfx` as a quiet room, not as a drone that wants attention.

**Sidechain duck.** Music, and sometimes effects, drop in level while the voice is present and return when the phrase ends. Amounts, attack, and release are in `audio-mix.md`. Ducking is a mix move, not a creative excuse to delete the music.

## Motion curves

**Ease out.** Arrives quickly and settles. Default for UI that should feel finished. The entrance is 0.3 to 0.6 seconds. See `pacing.md`.

**Ease in.** Leaves slowly then goes. Rare in a short film. An exit should be faster than an entrance, 0.2 to 0.3 seconds, so the cut feels decided.

**Spring.** A little overshoot, then settle. Use it when the object should feel physical: a card, a toggle, a logo that lands. Keep the overshoot small, well under a tenth of the travel, or the product looks like a toy. Do not spring a serious number. A stat eases out and stops.

**Linear.** Almost never what you want for an entrance. It reads as unfinished. If a default timeline gave you linear or a one second fade, replace it by hand. That repair is the job, not a polish pass you might skip.

## How to choose

Name the beat, then the move. "The word _export_ is at 4.2 seconds, so the button hit-stops there and the click sits 20 ms later." If the sentence does not sound like that, you are decorating.
