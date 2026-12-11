import { describe, expect, it } from 'vitest';
import { cuesFromWords, renderVtt, vttTimestamp, wordsFromAlignment, type WordStamp } from './captions.js';

const hi = {
  characters: ['H', 'i', ' ', 'y', 'o'],
  character_start_times_seconds: [0, 0.1, 0.2, 0.3, 0.4],
  character_end_times_seconds: [0.1, 0.2, 0.25, 0.4, 0.5],
};

describe('wordsFromAlignment', () => {
  it('groups characters into words and drops whitespace', () => {
    expect(wordsFromAlignment(hi)).toEqual([
      { word: 'Hi', start: 0, end: 0.2 },
      { word: 'yo', start: 0.3, end: 0.5 },
    ]);
  });

  it('returns nothing for a missing alignment or a blank line', () => {
    expect(wordsFromAlignment(undefined)).toEqual([]);
    expect(
      wordsFromAlignment({
        characters: [' ', '\n'],
        character_start_times_seconds: [0, 0.1],
        character_end_times_seconds: [0.1, 0.2],
      }),
    ).toEqual([]);
  });

  it('uses the shortest alignment array', () => {
    expect(
      wordsFromAlignment({
        characters: ['A', 'B'],
        character_start_times_seconds: [0],
        character_end_times_seconds: [0.2, 0.4],
      }),
    ).toEqual([{ word: 'A', start: 0, end: 0.2 }]);
  });
});

describe('cues and VTT', () => {
  const words: WordStamp[] = [
    { word: 'Hello', start: 0, end: 0.4 },
    { word: 'there.', start: 0.45, end: 0.9 },
    { word: 'Next', start: 1.0, end: 1.3 },
    { word: 'line', start: 1.35, end: 1.7 },
  ];

  it('breaks cues on sentence punctuation', () => {
    expect(cuesFromWords(words).map((cue) => cue.text)).toEqual(['Hello there.', 'Next line']);
  });

  it('breaks on a long pause and on line length', () => {
    const paused: WordStamp[] = [
      { word: 'Wait', start: 0, end: 0.3 },
      { word: 'now', start: 1.2, end: 1.5 },
    ];
    expect(cuesFromWords(paused)).toHaveLength(2);
    const long = Array.from({ length: 10 }, (_, index) => ({
      word: 'word',
      start: index * 0.2,
      end: index * 0.2 + 0.15,
    }));
    const cues = cuesFromWords(long);
    expect(cues[0]?.text.split(' ')).toHaveLength(8);
    expect(cues[1]?.text.split(' ')).toHaveLength(2);
  });

  it('formats WebVTT timestamps and cue bodies', () => {
    expect(vttTimestamp(0.5)).toBe('00:00:00.500');
    expect(vttTimestamp(65.25)).toBe('00:01:05.250');
    const vtt = renderVtt(cuesFromWords(words));
    expect(vtt.startsWith('WEBVTT\n')).toBe(true);
    expect(vtt).toContain('00:00:00.000 --> 00:00:00.900');
    expect(vtt).toContain('Hello there.');
    expect(vtt).toContain('Next line');
    expect(renderVtt([{ start: 0, end: 1, text: 'Use <Button> & save' }])).toContain('Use &lt;Button&gt; &amp; save');
    expect(renderVtt([{ start: 0, end: 1, text: 'Hello there.' }])).toContain('Hello there.');
  });
});
