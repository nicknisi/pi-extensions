/** How long an untouched questionnaire waits before the agent moves on. */
export const QUESTION_TIMEOUT_MS = 5 * 60 * 1000;

/** The timeout in whole minutes, for the texts that mention it. */
export const TIMEOUT_MINUTES = QUESTION_TIMEOUT_MS / 60_000;

/** What the model receives when the timer fires. */
export const TIMEOUT_MESSAGE = `The user is away: nobody touched these questions for ${TIMEOUT_MINUTES} minutes. Keep going rather than stopping to wait: pick your recommended option (or best judgment) for each question and proceed with the work, including design, direction, and scope choices on reversible work (local edits, tests, git commits/branches). State what you chose so the user can review or redirect when they return. Only pause on unrequested destructive, irreversible, or external actions (deleting data outside version control, messaging people, deploying/publishing, or spending money).`;

/**
 * Start the AFK timer for one questionnaire. The caller stops it on the first interaction with
 * the dialog, so once the user engages there is no time limit. The returned stop function is
 * safe to call more than once.
 */
export function startAfkTimer(onTimeout: () => void, ms = QUESTION_TIMEOUT_MS): () => void {
  const timer = setTimeout(onTimeout, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}
