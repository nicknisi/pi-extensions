import { truncateHead, type ExecOptions, type ExecResult, type ExtensionAPI } from '@earendil-works/pi-coding-agent';

export type Runner = Pick<ExtensionAPI, 'exec'>;

export function clipOutput(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const result = truncateHead(trimmed, { maxLines: 40, maxBytes: 4000 });
  return result.truncated ? `${result.content}\n[output truncated]` : result.content;
}

export async function runChecked(
  pi: Runner,
  command: string,
  args: string[],
  options: { cwd: string; timeout: number; signal?: AbortSignal },
): Promise<ExecResult> {
  options.signal?.throwIfAborted();
  const execOptions: ExecOptions = {
    cwd: options.cwd,
    timeout: options.timeout,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  let result: ExecResult;
  try {
    result = await pi.exec(command, args, execOptions);
  } catch (error) {
    options.signal?.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || message.includes('ENOENT')) {
      throw new Error(`${command} executable not found. Install it and put ${command} on PATH. Run /video-doctor.`);
    }
    throw new Error(`${command} could not execute: ${clipOutput(message)}`);
  }
  if (options.signal?.aborted || result.killed) {
    throw new Error(`${command} was cancelled or timed out.`);
  }
  if (result.code !== 0) {
    const detail = clipOutput(result.stderr || result.stdout);
    throw new Error(`${command} failed (exit ${result.code}).${detail ? `\n${detail}` : ''}`);
  }
  return result;
}
