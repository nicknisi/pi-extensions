/**
 * One state model for the whole bottom of the screen. The editor, footer
 * and above-row all read from here instead of each tracking
 * "is pi working" on its own.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import type { TUI } from '@earendil-works/pi-tui';
import type { ComposerConfig, StateName } from './config.js';

export type ContextColor = 'success' | 'accent' | 'warning' | 'error' | 'dim';

/** pi's embedded StatusIndicator (working, retry, compaction, branch summary). */
export interface IndicatorLike {
  renderInBorder(width: number): string;
  renderSpinnerInBorder(width: number): string;
}

export interface FooterDataLike {
  getGitBranch(): string | null;
  getExtensionStatuses(): ReadonlyMap<string, string>;
}

export interface EditorLike {
  getText(): string;
  pasteCount(): number;
}

export interface Runtime {
  pi?: ExtensionAPI | undefined;
  ctx?: ExtensionContext | undefined;
  tui?: TUI | undefined;
  theme?: Theme | undefined;
  footerData?: FooterDataLike | undefined;
  editor?: EditorLike | undefined;
  /** The keybindings pi injects into the editor factory (follows the user's config). */
  keybindings?: { getKeys(action: never): string[] } | undefined;
  /** Between agent_start and agent_settled, or during a /composer preview. */
  busy: boolean;
  busySince: number;
  tool?: { name: string; detail: string; since: number } | undefined;
  toolCalls: Set<string>;
  prompt?: { title: string } | undefined;
  indicator?: IndicatorLike | undefined;
  contextColor?: ContextColor | undefined;
  sessionName?: string | undefined;
  labelOverride?: string | undefined;
  /** Output tokens this run (estimated from streamed text when the provider hasn't reported usage yet). */
  tokens: number;
  tokensDone: number;
  /** Tokens per one-second bucket, newest last. */
  tps: number[];
  tpsAt: number;
  toast?: { text: string; until: number } | undefined;
  paneFocused: boolean;
  /** /composer preview pins the visual state. */
  preview?: StateName | undefined;
  now: () => number;
}

export function createRuntime(): Runtime {
  return {
    busy: false,
    busySince: 0,
    toolCalls: new Set(),
    tokens: 0,
    tokensDone: 0,
    tps: [],
    tpsAt: 0,
    paneFocused: true,
    now: () => Date.now(),
  };
}

const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;

function compactionReserve(rt: Runtime): number | undefined {
  if (typeof rt.pi?.getSettings !== 'function') return undefined;
  let c: ReturnType<ExtensionAPI['getSettings']>['compaction'];
  try {
    c = rt.pi.getSettings()?.compaction;
  } catch {
    return undefined;
  }
  if (c?.enabled === false) return 0;
  const model = rt.ctx?.model;
  const entry = model ? c?.modelOverrides?.[`${model.provider}/${model.id}`] : undefined;
  const reserve =
    entry?.reserveTokens !== undefined ? entry.reserveTokens : (c?.reserveTokens ?? DEFAULT_COMPACTION_RESERVE_TOKENS);
  return typeof reserve === 'number' && Number.isSafeInteger(reserve) && reserve >= 0 ? reserve : undefined;
}

/** Derive the meter from the current settings and this paint's session projection. */
export function contextSnapshot(rt: Runtime, usage = rt.ctx?.getContextUsage() ?? null) {
  const reserve = usage && compactionReserve(rt);
  const limit = Math.max(0, (usage?.contextWindow ?? 0) - (reserve ?? 0));
  let left: number | undefined;
  if (rt.preview === 'nearFull') left = 8;
  else if (usage?.percent != null) {
    if (reserve && usage.tokens != null && usage.contextWindow > 0) {
      left = limit === 0 ? 0 : Math.max(0, Math.min(100, Math.round(100 - (usage.tokens / limit) * 100)));
    } else left = Math.max(0, Math.round(100 - usage.percent));
  }
  return { left, limit, tokens: usage?.tokens ?? 0 };
}

/** Colour of the context meter: checkpoint's policy colour when it publishes one. */
export function contextColor(rt: Runtime, left: number): ContextColor {
  if (rt.preview === 'nearFull') return 'error';
  return rt.contextColor ?? (left > 50 ? 'success' : left > 20 ? 'warning' : 'error');
}

export function isScrolledBack(rt: Runtime): boolean {
  const tui = rt.tui as (TUI & { isFollowingOutput?: boolean; mode?: string }) | undefined;
  return tui?.mode === 'fullscreen' && tui.isFollowingOutput === false;
}

/** Every visual state that currently applies, lowest precedence first. */
export function activeStates(rt: Runtime, context = contextSnapshot(rt)): StateName[] {
  if (rt.preview) return rt.preview === 'idle' ? ['idle'] : ['idle', rt.preview];
  const states: StateName[] = ['idle'];
  const text = rt.editor?.getText() ?? '';
  if (text.length > 0) states.push('typing');
  if (text.includes('\n') || (rt.editor?.pasteCount() ?? 0) > 0) states.push('paste');
  if (isScrolledBack(rt)) states.push('scrolled');
  const { left } = context;
  if (
    rt.contextColor === 'warning' ||
    rt.contextColor === 'error' ||
    (rt.contextColor === undefined && left !== undefined && left < 15)
  )
    states.push('nearFull');
  if (rt.busy) states.push('working');
  if (rt.busy && rt.tool) states.push('tool');
  if (rt.prompt) states.push('prompt');
  return states;
}

/** Merge per-state overrides in precedence order. */
export function stateLook<T extends object>(
  states: StateName[],
  base: T,
  overrides: Partial<Record<StateName, Partial<T>>>,
): T {
  return states.reduce((look, s) => ({ ...look, ...overrides[s] }), base);
}

/** Resolve the magic colour "context" to the current context colour. */
export function resolveColor(rt: Runtime, color: string, left: number | undefined): string {
  if (color !== 'context') return color;
  return left === undefined ? 'warning' : contextColor(rt, left);
}

export function elapsed(rt: Runtime): number {
  return rt.busy ? rt.now() - rt.busySince : 0;
}

/** Record streamed output for the tokens and tps items. */
export function noteTokens(rt: Runtime, total: number): void {
  const delta = Math.max(0, total - rt.tokens);
  rt.tokens = total;
  const second = Math.floor(rt.now() / 1000);
  if (rt.tpsAt === 0) rt.tpsAt = second;
  while (rt.tpsAt < second) {
    rt.tps.push(0);
    rt.tpsAt++;
  }
  if (rt.tps.length === 0) rt.tps.push(0);
  rt.tps[rt.tps.length - 1]! += delta;
  if (rt.tps.length > 32) rt.tps.splice(0, rt.tps.length - 32);
}

export function resetRun(rt: Runtime): void {
  rt.tokens = 0;
  rt.tokensDone = 0;
  rt.tps = [];
  rt.tpsAt = 0;
  rt.tool = undefined;
  rt.toolCalls.clear();
}

export type { ComposerConfig };
