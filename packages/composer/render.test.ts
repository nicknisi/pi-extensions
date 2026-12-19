import { visibleWidth } from '@earendil-works/pi-tui';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrom, STATES } from './config.js';
import { ansiTheme, plainTheme, renderAll, runtimeFor, SCENARIOS, stockLines } from './fixtures.js';
import { geometry, renderAbove, renderEditor, renderFooter } from './render.js';
import { activeStates, contextSnapshot } from './state.js';
import { clipStats } from './layout.js';
import { STYLES, type StyleName } from './styles.js';

const WIDTHS = [40, 80, 120, 380];
const styles = Object.keys(STYLES) as StyleName[];

beforeEach(() => {
  clipStats.count = 0;
});

describe('every style, state and width', () => {
  for (const style of styles)
    for (const theme of [plainTheme, ansiTheme])
      for (const width of WIDTHS)
        it(`${style} @ ${width} (${theme === plainTheme ? 'plain' : 'ansi'})`, () => {
          const cfg = loadFrom({ style }).config;
          for (const state of STATES) {
            const frame = renderAll(cfg, SCENARIOS[state], width, theme);
            for (const line of [...frame.above, ...frame.editor, ...frame.footer])
              expect(visibleWidth(line), `${state}: ${JSON.stringify(line)}`).toBe(width);
          }
          // Nothing was cut off to make it fit: every row was laid out to the width.
          expect(clipStats.count).toBe(0);
        });
});

const text = (lines: string[]) => lines.map((l) => l.trimEnd()).join('\n');

describe('box (the default)', () => {
  const cfg = loadFrom({}).config;

  it('matches the 0.x box and statusline footer at 120 columns', () => {
    const frame = renderAll(cfg, SCENARIOS.idle, 120);
    expect(frame.editor[0]).toMatch(/^╭─+ Pi Footer Composer Design Mockups ─╮$/);
    expect(frame.editor[1]).toMatch(/^│ ❯ +│$/);
    expect(frame.editor[2]).toMatch(/^╰─+╯$/);
    const footer = frame.footer[0]!;
    expect(footer).toContain('Claude Opus 5.5 high │ ');
    expect(footer).toMatch(/━+╌* 71% ctx \(58K\)/);
    expect(footer.trimEnd()).toMatch(/feat\/artifact-reply-any-comment$/);
    expect(frame.above).toEqual([]);
  });

  it('keeps the context meter at 40 columns (F3), dropping lower-priority items first', () => {
    const footer = renderAll(cfg, SCENARIOS.idle, 40).footer[0]!;
    expect(footer).toContain('71%');
    expect(footer).not.toContain('goal');
  });

  it('shows the working message above the box and spins the prompt', () => {
    const frame = renderAll(cfg, SCENARIOS.working, 80);
    expect(frame.above[0]).toContain('Morse coding gravity');
    expect(frame.editor[1]).toMatch(/^│ ⠋ /);
  });
});

describe('slab', () => {
  const cfg = loadFrom({ style: 'slab' }).config;

  it('is a shaded slab with the same status row as box', () => {
    const slab = renderAll(cfg, SCENARIOS.idle, 120);
    const box = renderAll(loadFrom({}).config, SCENARIOS.idle, 120);
    expect(slab.editor[1]).toMatch(/^ › /);
    expect(slab.editor.some((l) => /[╭╮╰╯│]/.test(l))).toBe(false);
    expect(slab.footer).toEqual(box.footer);
  });

  it('shows the working line with elapsed time, and its "esc to interrupt" only while working', () => {
    expect(renderAll(cfg, SCENARIOS.working, 120).above[0]).toMatch(/Morse coding gravity.* │ 12s │ esc to interrupt/);
    expect(renderAll(cfg, SCENARIOS.idle, 120).above).toEqual([]);
  });
});

describe('every slot works in every style', () => {
  const SLOT_NAMES = [
    'above',
    'topLeft',
    'topRight',
    'bottomLeft',
    'bottomRight',
    'rightPrompt',
    'footerLeft',
    'footerRight',
  ];
  for (const style of styles)
    it(style, () => {
      const slots = Object.fromEntries(SLOT_NAMES.map((n) => [n, [`text:<${n}>`, 'cwd']]));
      const cfg = loadFrom({ style, slots }).config;
      const frame = renderAll(cfg, SCENARIOS.idle, 160);
      const screen = [...frame.above, ...frame.editor, ...frame.footer].join('\n');
      for (const n of SLOT_NAMES) expect(screen, n).toContain(`<${n}>`);
    });
});

describe('generic options (no style needed)', () => {
  it('heavy padded box with a placeholder', () => {
    const cfg = loadFrom({ box: { border: 'heavy', padY: 1, placeholder: 'Ask pi anything' } }).config;
    const idle = renderAll(cfg, SCENARIOS.idle, 80);
    expect(idle.editor[0]).toMatch(/^┏━.*━┓$/);
    expect(idle.editor[1]).toMatch(/^┃ +┃$/);
    expect(idle.editor[2]).toContain('Ask pi anything');
  });

  it('a right prompt hides once the text reaches it', () => {
    const cfg = loadFrom({
      box: { border: 'none', padX: 0 },
      slots: { topRight: [], rightPrompt: ['context'] },
      items: { context: { show: 'percent', label: '', icon: '' } },
    }).config;
    expect(renderAll(cfg, SCENARIOS.idle, 120).editor.at(-1)).toMatch(/^❯ .*71%$/);
    // 73 typed characters: the right prompt still fits at 80, not at 76.
    expect(renderAll(cfg, SCENARIOS.typing, 80).editor[0]).toMatch(/columns +71%$/);
    expect(renderAll(cfg, SCENARIOS.typing, 76).editor[0]).not.toContain('71%');
  });

  it('key hints follow the state, and a dialog adds none of its own', () => {
    const cfg = loadFrom({ slots: { footerLeft: ['hints'], footerRight: ['context'] } }).config;
    expect(renderAll(cfg, SCENARIOS.idle, 120).footer[0]).toMatch(/ \/ commands · @ files · ! shell/);
    expect(renderAll(cfg, SCENARIOS.working, 120).footer[0]).toContain('interrupt');
    expect(renderAll(cfg, SCENARIOS.prompt, 120).footer[0]).not.toContain('interrupt');
  });
});

describe('composition', () => {
  it('a slot list in composer.json replaces the style slot', () => {
    const cfg = loadFrom({ slots: { footerLeft: ['context'], footerRight: [] } }).config;
    expect(text(renderAll(cfg, SCENARIOS.idle, 80).footer)).toMatch(/^ \S+ ━+╌* 71% ctx \(58K\)$/);
  });

  it('items.<name>.priority decides what survives a narrow row', () => {
    const cfg = loadFrom({
      slots: { footerLeft: ['model', 'branch'], footerRight: [] },
      items: { branch: { priority: 99 } },
    }).config;
    const footer = renderAll(cfg, SCENARIOS.idle, 40).footer[0]!;
    expect(footer).toContain('feat/');
  });

  it('prompt symbol and spinner are configurable, per state', () => {
    const cfg = loadFrom({
      prompt: { symbol: 'λ', states: { typing: { symbol: '»' } } },
      spinner: { frames: ['◐', '◓', '◑', '◒'] },
    }).config;
    expect(renderAll(cfg, SCENARIOS.idle, 80).editor[1]).toMatch(/^│ λ /);
    expect(renderAll(cfg, SCENARIOS.typing, 80).editor[1]).toMatch(/^│ » /);
    expect(renderAll(cfg, SCENARIOS.working, 80).editor[1]).toMatch(/^│ [◐◓◑◒] /);
  });
});

describe('/composer preview', () => {
  it('shows sample input and near-full context without an agent or real usage', () => {
    const cfg = loadFrom({}).config;
    const rt = runtimeFor(SCENARIOS.idle);
    const c = { cfg, rt, theme: plainTheme };
    const g = geometry(cfg, 80);
    rt.preview = 'typing';
    expect(renderEditor(c, 80, stockLines('', g.contentWidth))![1]).toContain('refactor the footer');
    rt.preview = 'nearFull';
    expect(renderFooter(c, 80)[0]).toContain('8% ctx');
  });
});

describe('robustness', () => {
  it('a slab background the theme does not know draws without a background instead of throwing', () => {
    const cfg = loadFrom({ style: 'slab', box: { background: 'nope' } }).config;
    const throwing = {
      ...plainTheme,
      bg: (token: string, text: string) => {
        if (token === 'nope') throw new Error('unknown bg');
        return text;
      },
    } as unknown as typeof plainTheme;
    expect(() => renderAll(cfg, SCENARIOS.idle, 80, throwing)).not.toThrow();
  });
});

describe('context auto-compact scaling', () => {
  const cfg = loadFrom({ slots: { footerLeft: ['context'], footerRight: [] } }).config;

  function withCompaction(
    tokens: number,
    contextWindow: number,
    compaction: Record<string, unknown>,
    model = { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', provider: 'anthropic', reasoning: true },
  ) {
    const rt = runtimeFor(SCENARIOS.idle);
    rt.ctx = {
      ...rt.ctx,
      model,
      getContextUsage: () => ({ tokens, percent: (tokens / contextWindow) * 100, contextWindow }),
    } as typeof rt.ctx;
    rt.pi = {
      ...rt.pi,
      getSettings: () => ({ compaction }),
    } as typeof rt.pi;
    return rt;
  }

  it('reads usage once across the rows in a frame, including when usage is unknown', async () => {
    const rt = withCompaction(20_000, 100_000, { enabled: false });
    const usage = vi.spyOn(rt.ctx!, 'getContextUsage');
    const cfg = loadFrom({
      box: { color: 'context' },
      prompt: { color: 'context' },
      slots: { topRight: ['context'], footerLeft: ['context'], footerRight: [], above: ['context'] },
      items: { context: { color: 'context' } },
    }).config;
    const c = { cfg, rt, theme: plainTheme };
    const paint = () => [
      ...renderAbove(c, 120),
      ...renderEditor(c, 120, stockLines('', geometry(cfg, 120).contentWidth))!,
      ...renderFooter(c, 120),
    ];
    expect(paint().filter((line) => line.includes('80% ctx (20K)'))).toHaveLength(3);
    expect(usage).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    usage.mockReturnValue(undefined);
    expect(paint().filter((line) => line.includes('100% ctx'))).toHaveLength(3);
    expect(usage).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    usage.mockReturnValue({ tokens: 90_000, percent: 90, contextWindow: 100_000 });
    expect(paint().filter((line) => line.includes('10% ctx (90K)'))).toHaveLength(3);
    expect(usage).toHaveBeenCalledTimes(3);
  });

  it('refreshes on the next synchronous paint or a session switch', () => {
    const rt = withCompaction(20_000, 100_000, { enabled: false });
    const c = { cfg, rt, theme: plainTheme };
    expect(renderFooter(c, 120)[0]).toContain('80% ctx (20K)');
    vi.spyOn(rt.ctx!, 'getContextUsage').mockReturnValue({ tokens: 50_000, percent: 50, contextWindow: 100_000 });
    expect(renderFooter(c, 120)[0]).toContain('50% ctx (50K)');
    rt.ctx = withCompaction(95_000, 100_000, { enabled: false }).ctx;
    const above = loadFrom({ slots: { above: ['context'] } }).config;
    expect(renderAbove({ ...c, cfg: above }, 120)[0]).toContain('5% ctx (95K)');
  });

  it('notices a branch change and new compaction settings between synchronous partial paints', () => {
    const compaction = { enabled: true, reserveTokens: 0 };
    const rt = withCompaction(20_000, 100_000, compaction);
    let leaf = 'first';
    rt.ctx!.sessionManager.getLeafId = () => leaf;
    const usage = vi.spyOn(rt.ctx!, 'getContextUsage');
    const cfg = loadFrom({ slots: { above: ['context'], topRight: ['context'], footerRight: ['context'] } }).config;
    const c = { cfg, rt, theme: plainTheme };
    expect(renderAbove(c, 120)[0]).toContain('80% ctx');
    compaction.reserveTokens = 50_000;
    expect(renderFooter(c, 120)[0]).toContain('60% ctx');
    leaf = 'second';
    usage.mockReturnValue({ tokens: 40_000, percent: 40, contextWindow: 100_000 });
    expect(renderEditor(c, 120, stockLines('', geometry(cfg, 120).contentWidth))![0]).toContain('20% ctx');
    expect(usage).toHaveBeenCalledTimes(2);
  });

  it('scales percent, nearFull state, and tokens ceiling against compaction.modelOverrides', () => {
    const compaction = {
      enabled: true,
      reserveTokens: 16_384,
      modelOverrides: { 'anthropic/claude-opus-5-5': { reserveTokens: 600_000 } },
    };
    const mid = withCompaction(200_000, 1_000_000, compaction);
    expect(contextSnapshot(mid).left).toBe(50);
    expect(renderFooter({ cfg, rt: mid, theme: plainTheme }, 80)[0]).toContain('50% ctx (200K)');

    const low = withCompaction(360_000, 1_000_000, compaction);
    expect(contextSnapshot(low).left).toBe(10);
    expect(activeStates(low)).toContain('nearFull');

    const tokensCfg = loadFrom({
      slots: { footerLeft: ['context'], footerRight: [] },
      items: { context: { show: 'tokens' } },
    }).config;
    expect(renderFooter({ cfg: tokensCfg, rt: mid, theme: plainTheme }, 80)[0]).toContain('200K/400K');
  });

  it('uses the full context window when auto-compaction is disabled or reserveTokens is 0', () => {
    const disabled = withCompaction(200_000, 1_000_000, {
      enabled: false,
      modelOverrides: { 'anthropic/claude-opus-5-5': { reserveTokens: 600_000 } },
    });
    expect(contextSnapshot(disabled).left).toBe(80);

    const zero = withCompaction(200_000, 1_000_000, {
      enabled: true,
      reserveTokens: 16_384,
      modelOverrides: { 'anthropic/claude-opus-5-5': { reserveTokens: 0 } },
    });
    expect(contextSnapshot(zero).left).toBe(80);
  });

  it('clamps to 0% when usage or reserve meets or exceeds the ceiling', () => {
    const past = withCompaction(420_000, 1_000_000, {
      enabled: true,
      modelOverrides: { 'anthropic/claude-opus-5-5': { reserveTokens: 600_000 } },
    });
    expect(contextSnapshot(past).left).toBe(0);

    const hugeReserve = withCompaction(10_000, 200_000, { enabled: true, reserveTokens: 250_000 });
    expect(contextSnapshot(hugeReserve).left).toBe(0);
  });
});
