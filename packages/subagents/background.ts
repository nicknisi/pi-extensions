import type { RunStorage, SpawnResult, Verification } from '@nicknisi/pi-shared';

/** Keep runtime evidence separate from (and ahead of) clipped worker prose. */
export function runEvidence({
  verification,
  storage,
}: {
  verification?: Verification | undefined;
  storage?: RunStorage | undefined;
}): string {
  const lines: string[] = [];
  if (verification) lines.push(`Check ${verification.outcome} · export ${verification.verdict}`);
  if (storage) {
    const issues = Object.entries(storage).filter(([, state]) => state === 'unavailable' || state === 'partial');
    if (issues.length) lines.push(`Storage: ${issues.map(([key, state]) => `${key} ${state}`).join(', ')}`);
  }
  return lines.join(' · ');
}

/** How much of a child's answer reaches the model, for foreground results and background notices alike. */
export const MAX_TASK_OUTPUT_CHARS = 4000;

/**
 * The transcript message a finished background run posts, with its delivery options. A fresh run's
 * notice carries the answer and wakes the parent: it starts a turn when the session is idle, or is
 * steered in at the next tool boundary when busy, so the model never has to poll `fleet`. A resumed
 * run finishes after the session was reopened, with its original caller gone, so its notice waits
 * for the next prompt rather than starting work unprompted (as resumed workflows do). A run stopped
 * through its cancel signal (a fleet/radar cancel, or the session quitting or switching) doesn't wake
 * it either: whoever stopped it already knows, and a turn started during shutdown would outlive the
 * session. A timeout or budget abort is the child failing, so it still wakes the parent.
 */
export function backgroundNotice(
  runId: string,
  label: string,
  result: SpawnResult,
  { resumed, stopped }: { resumed: boolean; stopped: boolean },
) {
  const evidence = runEvidence(result);
  const name = `${evidence ? `${evidence}\n` : ''}${resumed ? 'Resumed' : 'Background'} subagent ${runId.slice(0, 8)} (${label})`;
  const content = result.ok
    ? `${name} completed\n\n${result.text.slice(0, MAX_TASK_OUTPUT_CHARS)}`
    : `${name} failed: ${result.error}${result.text ? `\n\nPartial output:\n${result.text.slice(0, 1000)}` : ''}`;
  return {
    message: {
      customType: 'subagents:background',
      content,
      display: true,
      details: {
        runId,
        ok: result.ok,
        ...(result.verification && { verification: result.verification }),
        ...(result.storage && { storage: result.storage }),
      },
    },
    options: resumed || stopped ? {} : { triggerTurn: true, deliverAs: 'steer' as const },
  };
}
