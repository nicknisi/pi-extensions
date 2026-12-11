import { describe, expect, it } from 'vitest';
import { captionsPathFor, contentHash, stableStringify, timestampsPathFor } from './cache.js';

describe('cache keys', () => {
  it('stringifies objects with stable key order', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
  });

  it('changes the hash when settings change and ignores key order', () => {
    const left = contentHash({ kind: 'tts', text: 'Hi', voiceId: 'voice', stability: 0.5 });
    const right = contentHash({ stability: 0.5, voiceId: 'voice', text: 'Hi', kind: 'tts' });
    expect(left).toBe(right);
    expect(contentHash({ kind: 'tts', text: 'Hi!', voiceId: 'voice', stability: 0.5 })).not.toBe(left);
  });

  it('places timestamp and caption sidecars beside the mp3', () => {
    expect(timestampsPathFor('/tmp/line.mp3')).toBe('/tmp/line.timestamps.json');
    expect(captionsPathFor('/tmp/line.mp3')).toBe('/tmp/line.vtt');
  });
});
