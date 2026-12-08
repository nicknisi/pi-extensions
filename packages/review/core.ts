/**
 * The review engine, free of pi and of any other host: it imports nothing outside this package and node itself.
 * A caller passes in a Host (how to run a model session, how to read a file at the base commit) and gets a Result back.
 */
export { review } from './review.js';
export { score } from './score.js';
export { toComment, toText } from './format.js';
export { loadRules, inScope, ignores, type DocRef, type FileRules, type Rule } from './greptile.js';
export { parseDiff, anchored, type ChangedFile, type Hunk } from './diff.js';
export type {
  Coverage,
  Finding,
  Host,
  Input,
  Lens,
  Priority,
  Result,
  RunRequest,
  Score,
  Tool,
  Usage,
} from './types.js';
