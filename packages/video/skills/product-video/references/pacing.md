# Pacing

Default timelines are slow. Short films die in the holds. These numbers are the ones to type. Change one only when you can say what it broke.

## Hook

Something the viewer can repeat has to start inside **1.5 seconds**. A logo sitting alone does not count. The hook can be a word, a hit, or the first frame of the fake-out in an unhinged open, as long as the turn has begun. Check it on the contact sheet: if frame two is still a blank title, the hook is late.

## Reading speed

People read and hear short lines at about **3 words a second**. After the line is spoken, leave about **1 second** of buffer before the picture abandons the words, unless a smash cut is the joke and the words are already finished.

A 9 word line is about 3 seconds of voice plus 1 second of buffer, so the idea owns about 4 seconds of picture. If the duration cannot afford that, cut words. Do not speed the voice until it sounds like a disclaimer.

Captions follow the same clock. A cue that is on screen for less than the time it takes to read it is a failure even if the voice is pretty.

## Entrances and exits

- **Entrance: 0.3 to 0.6 seconds.** The element has finished arriving in that window. A two second ease is a default you forgot to edit.
- **Exit: 0.2 to 0.3 seconds.** Faster than the entrance. The viewer should feel the cut was chosen.
- Exits that fade for a full second read as apology. Use them only when the brief asks for a soft ending.

## Audio hit lag

The impact sound starts **0 to 50 ms after** the visual event. Before the frame, the hit feels early and cheap. Later than 50 ms, it feels like a mistake. A riser may lead the hit. The impact itself still sits in that 0 to 50 ms window after the picture.

Pin the visual frame to a word `start` from the timestamp JSON, then place the effect a hair after that time. Subtract the two timestamps. A full-length `audio_waveform` is too coarse for a 20 ms gap: on a 45 second picture, two cues that close can land on the same column. Use the JSON for the gap. Use the waveform to see the phrase, the pause, and whether the hit is in the right neighborhood.

## Fixing sluggish timing

When a render feels slow and you cannot say why, do this in order:

1. Find every entrance longer than 0.6 seconds and every exit longer than 0.3 seconds. Shorten them into the ranges above.
2. Find every hold where the words are already finished and the picture is waiting out of politeness. Cut the hold. Leave the one second read buffer, not three.
3. Move the cut onto the word or the downbeat. If the cut is "close enough", it is late.
4. Delete one element from any scene that has two focal motions.
5. Render a contact sheet and a waveform again. Look at them. Do not declare it tighter because you edited a number.

Linear fades and one second defaults are the usual source. They are not a style. Replace them by hand.
