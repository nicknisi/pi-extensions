import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { declareUnlessSearchable } from '@nicknisi/pi-shared/tools';
import { Type } from 'typebox';
import { registerDoctor } from './doctor.js';
import { executeSfx, executeSpeech } from './elevenlabs.js';
import { executeContactSheet, executeWaveform } from './inspect.js';

export const TOOL_NAMES = ['elevenlabs_tts', 'elevenlabs_sfx', 'audio_waveform', 'contact_sheet'] as const;

const speechSchema = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 5000, description: 'Words to speak.' }),
  voice: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 80,
      description: 'ElevenLabs voice id. Default: video.json voiceId, or 21m00Tcm4TlvDq8ikWAM.',
    }),
  ),
  model: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 80,
      description: 'ElevenLabs model id. Default: video.json modelId, or eleven_multilingual_v2.',
    }),
  ),
  stability: Type.Optional(
    Type.Number({ minimum: 0, maximum: 1, description: 'Voice stability, 0 to 1. Default 0.5.' }),
  ),
  similarity: Type.Optional(
    Type.Number({ minimum: 0, maximum: 1, description: 'Similarity boost, 0 to 1. Default 0.75.' }),
  ),
  output: Type.Optional(
    Type.String({
      minLength: 1,
      description: 'Optional .mp3 path. Word JSON and VTT are written beside it. Omit to use the cache path.',
    }),
  ),
});

const sfxSchema = Type.Object({
  prompt: Type.String({
    minLength: 1,
    maxLength: 1000,
    description: 'What the sound effect should be. Not spoken text.',
  }),
  duration: Type.Optional(
    Type.Number({
      minimum: 0.5,
      maximum: 30,
      description: 'Length in seconds, 0.5 to 30. Omit to let the service choose.',
    }),
  ),
  promptInfluence: Type.Optional(
    Type.Number({
      minimum: 0,
      maximum: 1,
      description: 'How closely to follow the prompt, 0 to 1. Sent as prompt_influence.',
    }),
  ),
  model: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 80,
      description: 'Sound-effect model id. Default: video.json sfxModelId, or the service default.',
    }),
  ),
  output: Type.Optional(Type.String({ minLength: 1, description: 'Optional .mp3 path. Omit to use the cache path.' })),
});

const cueSchema = Type.Object({
  time: Type.Number({ minimum: 0, description: 'Marker time in seconds from the start of the file.' }),
  label: Type.Optional(Type.String({ maxLength: 40, description: 'Short label drawn at the marker.' })),
});

const waveformSchema = Type.Object({
  path: Type.String({ minLength: 1, description: 'Audio or video file. A video file uses its audio stream.' }),
  cues: Type.Optional(
    Type.Array(cueSchema, {
      maxItems: 32,
      description: 'Optional timestamps to mark, such as cuts, hits, or word pauses.',
    }),
  ),
  output: Type.Optional(
    Type.String({ minLength: 1, description: 'PNG path. Default: <input basename>.waveform.png next to the input.' }),
  ),
});

const contactSchema = Type.Object({
  path: Type.String({ minLength: 1, description: 'Video file to sample.' }),
  fps: Type.Optional(
    Type.Number({
      minimum: 0.1,
      maximum: 30,
      description: 'Frames per second to sample when count is omitted. Ignored when count is set.',
    }),
  ),
  count: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 64, description: 'How many frames to place on the sheet. Default 12.' }),
  ),
  columns: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: 'Grid columns. Default 4.' })),
  size: Type.Optional(Type.Integer({ minimum: 120, maximum: 960, description: 'Cell width in pixels. Default 320.' })),
  output: Type.Optional(
    Type.String({ minLength: 1, description: 'PNG path. Default: <input basename>.contact.png next to the input.' }),
  ),
});

const writesFile = { readOnlyHint: false, destructiveHint: false, idempotentHint: true } as const;

/**
 * Video and audio helpers for product films: timestamped speech, sound effects,
 * waveform and contact-sheet inspection, and /video-doctor.
 * Rendering stays with the renderer CLI (`cargo run --release -- render`, `npx hyperframes render`).
 */
export default function videoExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: 'elevenlabs_tts',
    label: 'ElevenLabs Speech',
    description:
      'Synthesize speech with ElevenLabs /with-timestamps. Writes an mp3, word-level timestamp JSON, and a VTT caption file. Uses ELEVENLABS_API_KEY (or apiKey in ~/.pi/agent/configs/video.json). Cached by text and voice settings under the pi-video cache. Does not print the API key.',
    exposure: 'deferred',
    annotations: { ...writesFile, openWorldHint: true },
    parameters: speechSchema,
    execute: (_id, params, signal, _update, ctx) => executeSpeech(params, signal, ctx.cwd),
  });

  pi.registerTool({
    name: 'elevenlabs_sfx',
    label: 'ElevenLabs Sound',
    description:
      'Generate a sound effect with ElevenLabs /v1/sound-generation and write an mp3. Cached by the prompt and settings. Uses ELEVENLABS_API_KEY. Does not print the API key.',
    exposure: 'deferred',
    annotations: { ...writesFile, openWorldHint: true },
    parameters: sfxSchema,
    execute: (_id, params, signal, _update, ctx) => executeSfx(params, signal, ctx.cwd),
  });

  pi.registerTool({
    name: 'audio_waveform',
    label: 'Audio Waveform',
    description:
      'Use ffmpeg to render a PNG of the waveform, a loudness bar strip, integrated loudness, and a labelled timestamp grid. Optional cue markers for cuts, hits, and voice pauses. Works on audio files and on the audio stream of a video. Returns the PNG path and, when the file is small enough, the image itself. fframes projects can also use audio analyze --waveform.',
    exposure: 'deferred',
    executionMode: 'sequential',
    annotations: { ...writesFile, openWorldHint: false },
    parameters: waveformSchema,
    execute: (_id, params, signal, _update, ctx) => executeWaveform(pi, params, signal, ctx.cwd),
  });

  pi.registerTool({
    name: 'contact_sheet',
    label: 'Contact Sheet',
    description:
      'Use ffmpeg to render a labelled frame-grid contact sheet PNG so timing, pacing, and layout can be checked visually. For any mp4, including Hyperframes output. fframes projects can also use strip.',
    exposure: 'deferred',
    executionMode: 'sequential',
    annotations: { ...writesFile, openWorldHint: false },
    parameters: contactSchema,
    execute: (_id, params, signal, _update, ctx) => executeContactSheet(pi, params, signal, ctx.cwd),
  });

  registerDoctor(pi);
  pi.on('session_start', () => declareUnlessSearchable(pi, TOOL_NAMES));
}
