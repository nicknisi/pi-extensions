import { readFileSync } from 'node:fs';
import type * as sdk from '@earendil-works/pi-coding-agent';
import { Loader, truncateToWidth, type TUI, visibleWidth } from '@earendil-works/pi-tui';
import type { SubagentRuntime } from '@nicknisi/pi-shared';
import { Type, type Static } from 'typebox';

const command = 'be-delusional';
const part = Type.String({ pattern: '\\S' });
const rewrite = Type.Object({ target: part, invariant: part, proof: part, honestFloor: part });

class RewriteProgress extends Loader {
  private readonly startTime = Date.now();

  constructor(
    tui: TUI,
    private readonly theme: sdk.Theme,
    private readonly getHelper: () => SubagentRuntime | undefined,
  ) {
    super(
      tui,
      (s) => s,
      (s) => s,
      '',
      {
        frames: ['▁▂▃▄▅', '▂▃▄▅▆', '▃▄▅▆▇', '▄▅▆▇█', '▃▄▅▆▇', '▂▃▄▅▆'],
        intervalMs: 200,
      },
    );
  }

  override render(width: number): string[] {
    const { theme } = this;
    const [run] = this.getHelper()?.listRuns() ?? [];
    const label = run?.status === 'queued' ? 'Waiting for helper' : 'Raising the bar';
    const seconds = Math.max(0, Math.floor((Date.now() - this.startTime) / 1000));
    const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    const title = theme.fg('accent', ` ${this.getRenderedIndicator()}  ${label}`);
    const clock = theme.fg('muted', `  ${time} `);
    const cancel = theme.fg('dim', ` /${command} --cancel `);
    const right = visibleWidth(title + clock + cancel) <= width ? clock + cancel : clock;

    const room = width - visibleWidth(right);
    if (room < 7) return [truncateToWidth(title, width, '')];
    const recent = (run?.transcript ?? []).filter((event) => event.kind === 'tool').slice(-3);
    let left = title;
    while (recent.length) {
      const trail = recent.map((event) => event.label).join(' → ');
      const candidate = title + theme.fg('muted', `  ·  ${trail}`);
      if (visibleWidth(candidate) <= room) {
        left = candidate;
        break;
      }
      recent.shift();
    }
    return [truncateToWidth(left, room, '…', true) + right];
  }

  dispose() {
    this.stop();
  }
}

function promptFor(
  args: string,
  messages: sdk.SessionProjection['messages'],
  contextWindow: number,
): string | undefined {
  const turns: string[] = [];
  let lastRequest = '';
  for (const message of messages) {
    if (message.role === 'compactionSummary' || message.role === 'branchSummary') {
      turns.push(`Summary: ${message.summary}`);
      continue;
    }
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const content = message.content;
    const text = (
      typeof content === 'string'
        ? content
        : content
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n')
    ).trim();
    if (!text) continue;
    if (message.role === 'user') lastRequest = text;
    turns.push(`${message.role}: ${text}`);
  }

  const task = args || lastRequest;
  if (!task) return;
  // Keep the request intact even if a long discussion pushes it out of the snapshot.
  const background = turns.join('\n\n').slice(-Math.min(contextWindow, 32_000));
  return `Conversation for context:\n${background}\n\nTask to rewrite:\n${task}`;
}

export default function beDelusional(pi: sdk.ExtensionAPI) {
  let sdkBound = false;
  let active: AbortController | undefined;
  let pending: string | undefined;

  function reset(ctx: sdk.ExtensionContext) {
    if (!active && !pending) return;
    active?.abort();
    active = undefined;
    pending = undefined;
    ctx.ui.setWidget(command, undefined);
  }
  pi.on('session_shutdown', (_event, ctx) => reset(ctx));
  pi.on('session_tree', (_event, ctx) => reset(ctx));

  function deliver(ctx: sdk.ExtensionContext, draft: string) {
    if (ctx.ui.getEditorText()) {
      pending = draft;
      ctx.ui.notify('Rewrite ready. Finish your current draft, then run /be-delusional to load it.', 'info');
      return;
    }
    ctx.ui.setEditorText(draft);
    pending = undefined;
    ctx.ui.notify('Rewrite ready. Edit it or press Enter to send.', 'info');
  }

  async function runRewrite(ctx: sdk.ExtensionCommandContext, prompt: string, run: AbortController) {
    try {
      let helper: SubagentRuntime | undefined;
      ctx.ui.setWidget(command, (tui, theme) => new RewriteProgress(tui, theme, () => helper));
      const [{ bindPiSdk, createSubagentRuntime }, piSdk] = await Promise.all([
        import('@nicknisi/pi-shared'),
        sdkBound ? Promise.resolve(undefined) : import('@earendil-works/pi-coding-agent'),
      ]);
      if (piSdk && !sdkBound) {
        bindPiSdk(piSdk);
        sdkBound = true;
      }
      if (run.signal.aborted) return;
      helper = createSubagentRuntime({
        namespace: command,
        parent: () => ctx,
        appendUsage: (record) => pi.appendUsage(record),
      });
      // Pi loads index.ts directly; package imports load dist/index.js.
      const file = new URL(import.meta.url.endsWith('.js') ? '../rewrite.md' : './rewrite.md', import.meta.url);
      const result = await helper.spawn({
        prompt,
        systemPrompt: readFileSync(file, 'utf8'),
        replaceSystemPrompt: true,
        outputSchema: rewrite,
        tools: ['read', 'grep', 'find', 'ls'],
        cwd: ctx.cwd,
        ...(ctx.thinkingLevel && { thinkingLevel: ctx.thinkingLevel }),
        signal: run.signal,
      });
      if (run.signal.aborted) return;
      if (!result.ok) throw new Error(result.error);
      const { target, invariant, proof, honestFloor } = result.data as Static<typeof rewrite>;
      deliver(
        ctx,
        [
          `Target: ${target.trim()}`,
          `Invariant: ${invariant.trim()}`,
          `Proof: ${proof.trim()}`,
          `Honest floor: ${honestFloor.trim()}`,
        ].join('\n\n'),
      );
    } catch (error) {
      if (!run.signal.aborted)
        ctx.ui.notify(`Rewrite failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
    } finally {
      if (active === run) {
        active = undefined;
        ctx.ui.setWidget(command, undefined);
      }
    }
  }

  pi.registerCommand(command, {
    description: 'Draft a measurable stretch goal for a task or your last request (--cancel to stop)',
    handler: async (args, ctx) => {
      if (ctx.mode !== 'tui') {
        ctx.ui.notify('/be-delusional needs the interactive Pi editor.', 'warning');
        return;
      }
      const task = args.trim();
      if (task === '--cancel') {
        reset(ctx);
        ctx.ui.notify('Rewrite cancelled.', 'info');
        return;
      }
      if (active) {
        ctx.ui.notify('Already rewriting. Use /be-delusional --cancel to stop.', 'warning');
        return;
      }
      if (pending) {
        if (!task) deliver(ctx, pending);
        else
          ctx.ui.notify(
            'Load your rewrite with /be-delusional or discard it with /be-delusional --cancel first.',
            'warning',
          );
        return;
      }
      if (!ctx.model) {
        ctx.ui.notify('Select a model with /model first.', 'warning');
        return;
      }
      const prompt = promptFor(task, ctx.sessionManager.buildSessionProjection().messages, ctx.model.contextWindow);
      if (!prompt) {
        ctx.ui.notify('What should I rewrite? Use /be-delusional <task>.', 'warning');
        return;
      }

      active = new AbortController();
      void runRewrite(ctx, prompt, active);
    },
  });
}
