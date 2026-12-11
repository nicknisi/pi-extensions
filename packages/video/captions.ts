export interface WordStamp {
  word: string;
  start: number;
  end: number;
}

export interface CaptionCue {
  start: number;
  end: number;
  text: string;
}

export interface CharacterAlignment {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
}

const MAX_CUE_WORDS = 8;
const MAX_CUE_CHARS = 42;
const WORD_GAP_SECONDS = 0.45;

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Group character alignment into words. Whitespace separates words and is not spoken. */
export function wordsFromAlignment(alignment: CharacterAlignment | undefined): WordStamp[] {
  if (!alignment) return [];
  const count = Math.min(
    alignment.characters.length,
    alignment.character_start_times_seconds.length,
    alignment.character_end_times_seconds.length,
  );
  const words: WordStamp[] = [];
  let chars = '';
  let start = 0;
  let end = 0;
  let open = false;
  const flush = () => {
    const word = chars.trim();
    if (open && word) {
      const safeStart = round3(Math.max(0, start));
      const safeEnd = round3(Math.max(safeStart, end));
      words.push({ word, start: safeStart, end: safeEnd });
    }
    chars = '';
    open = false;
  };
  for (let index = 0; index < count; index++) {
    const ch = alignment.characters[index] ?? '';
    const rawStart = alignment.character_start_times_seconds[index];
    const rawEnd = alignment.character_end_times_seconds[index];
    const charStart = typeof rawStart === 'number' && Number.isFinite(rawStart) ? rawStart : 0;
    const charEnd = typeof rawEnd === 'number' && Number.isFinite(rawEnd) ? rawEnd : charStart;
    if (ch.trim() === '') {
      flush();
      continue;
    }
    if (!open) {
      open = true;
      start = charStart;
    }
    chars += ch;
    end = charEnd;
  }
  flush();
  return words;
}

function sentenceEnd(word: string): boolean {
  return /[.!?]["')\]]*$/.test(word);
}

/**
 * Phrase cues for a caption file. JSON stays word-level; VTT is grouped so a line
 * can be read, breaking on a pause, a sentence, or a full line.
 */
export function cuesFromWords(words: readonly WordStamp[]): CaptionCue[] {
  const cues: CaptionCue[] = [];
  let bucket: WordStamp[] = [];
  const flush = () => {
    const first = bucket[0];
    const last = bucket[bucket.length - 1];
    if (!first || !last) return;
    cues.push({ start: first.start, end: last.end, text: bucket.map((word) => word.word).join(' ') });
    bucket = [];
  };
  for (const word of words) {
    const prev = bucket[bucket.length - 1];
    if (prev) {
      const text = `${bucket.map((entry) => entry.word).join(' ')} ${word.word}`;
      if (
        word.start - prev.end > WORD_GAP_SECONDS ||
        bucket.length >= MAX_CUE_WORDS ||
        text.length > MAX_CUE_CHARS ||
        sentenceEnd(prev.word)
      ) {
        flush();
      }
    }
    bucket.push(word);
  }
  flush();
  return cues;
}

export function vttTimestamp(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const secs = Math.floor((ms % 60_000) / 1000);
  const millis = ms % 1000;
  const pad = (value: number, width: number) => String(value).padStart(width, '0');
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(secs, 2)}.${pad(millis, 3)}`;
}

export function renderVtt(cues: readonly CaptionCue[]): string {
  const lines = ['WEBVTT', ''];
  cues.forEach((cue, index) => {
    const start = Math.max(0, cue.start);
    const end = Math.max(start + 0.001, cue.end);
    const text = cue.text
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('-->', '→')
      .replaceAll('\n', ' ')
      .trim();
    if (!text) return;
    lines.push(String(index + 1), `${vttTimestamp(start)} --> ${vttTimestamp(end)}`, text, '');
  });
  return `${lines.join('\n')}\n`;
}

export function isWordFile(value: unknown): value is { words: WordStamp[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const words = (value as { words?: unknown }).words;
  if (!Array.isArray(words)) return false;
  return words.every((word) => {
    if (!word || typeof word !== 'object') return false;
    const entry = word as { word?: unknown; start?: unknown; end?: unknown };
    return typeof entry.word === 'string' && typeof entry.start === 'number' && typeof entry.end === 'number';
  });
}
