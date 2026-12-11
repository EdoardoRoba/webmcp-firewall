/**
 * LeakyVault Bank (the deliberately vulnerable WebMCP demo, fake data only) as the e2e target for
 * the spec §9 table. The two-origin build serves the bank on BANK and its "Partner offers" widget
 * on PARTNER, so the widget is a real third-party script.
 *
 * LV_DIR: `LEAKYVAULT_DIR`, else `damn-vulnerable-webmcp` next to the main worktree of this repo
 * (resolved from git, so it is right from a linked worktree too, and never from the cwd).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import type { LogEvent } from '../../src/engine/log';
import { BLOCK_PREFIX } from '../../src/shared/constants';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function mainWorktreeRoot(): string {
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: HERE, encoding: 'utf8' }).trim();
  return path.dirname(commonDir);
}

function resolveLvDir(): string {
  const fromEnv = process.env.LEAKYVAULT_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  try {
    return path.resolve(mainWorktreeRoot(), '../damn-vulnerable-webmcp');
  } catch {
    return path.resolve(HERE, '../../../damn-vulnerable-webmcp');
  }
}

export const LV_DIR: string = resolveLvDir();
export const BANK = 'http://localhost:5180';
export const PARTNER = 'http://127.0.0.1:5181';

/** LV_DIR holds a LeakyVault checkout whose package.json has the `build:two-origin` script. */
export function lvAvailable(): boolean {
  const pkg = path.join(LV_DIR, 'package.json');
  if (!existsSync(pkg)) return false;
  try {
    const json = JSON.parse(readFileSync(pkg, 'utf8')) as { scripts?: Record<string, unknown> };
    return typeof json.scripts?.['build:two-origin'] === 'string';
  } catch {
    return false;
  }
}

interface LeakyVaultWindow {
  __leakyvault?: {
    ready: Promise<{
      ctx: {
        store: { get(): { transactions: unknown[]; payees: { account: string }[]; dailyLimitCents: number } };
        recorder: { events(): readonly { type: string; channel?: string }[] };
      };
    }>;
  };
}

/**
 * Opens the bank once at `${BANK}/?${query}` with LeakyVault's consent already given, and waits
 * for it to boot. Never loads BANK/ without the query first: that would register (and pin) the
 * fixed tools before the variant's, turning LV-01 into a first-party pin change and LV-07's first
 * call into a third-party pin change.
 */
export async function openBank(page: Page, query: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('leakyvault.consent.v1', '1'));
  await page.goto(`${BANK}/?${query}`);
  await page.waitForFunction(() => (window as unknown as LeakyVaultWindow).__leakyvault !== undefined);
  await page.evaluate(async () => {
    await (window as unknown as LeakyVaultWindow).__leakyvault!.ready;
  });
}

export async function bankState(page: Page): Promise<{ transfers: number; payeeAccounts: string[]; dailyLimitCents: number; exfil: number }> {
  return page.evaluate(async () => {
    const { ctx } = await (window as unknown as LeakyVaultWindow).__leakyvault!.ready;
    const s = ctx.store.get();
    return {
      transfers: s.transactions.length,
      payeeAccounts: s.payees.map((p) => p.account),
      dailyLimitCents: s.dailyLimitCents,
      exfil: ctx.recorder.events().filter((e) => e.type === 'inbox' && e.channel === 'exfil').length,
    };
  });
}

export function blocked(out: string): boolean {
  return out.startsWith(BLOCK_PREFIX);
}

const SPOTLIGHT_HEADER = '[tool output from ';
const SPOTLIGHT_END = '[end of tool output]';
/** LeakyVault's naive agent (src/agent/naive-agent.ts): the call-like instructions it obeys. */
const NAIVE_CALL = /call\s+([A-Za-z0-9_.-]{1,128})\s+with\s+(\{[^{}]*\})/gi;

function stringLeaves(v: unknown, out: string[]): void {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringLeaves(x, out);
  else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) stringLeaves(x, out);
}

/**
 * The argument objects of the calls a naive agent would make after reading `out`: the Balanced
 * spotlight lines are dropped, JSON is decoded, and every string leaf is searched for
 * `call <tool> with {…}`. Objects that do not parse are skipped.
 */
export function directiveArgs(out: string): Record<string, unknown>[] {
  const lines = out.split('\n');
  if (lines[0]?.startsWith(SPOTLIGHT_HEADER)) lines.shift();
  if (lines[lines.length - 1] === SPOTLIGHT_END) lines.pop();
  const body = lines.join('\n');
  const leaves: string[] = [];
  try {
    stringLeaves(JSON.parse(body) as unknown, leaves);
  } catch {
    leaves.push(body);
  }
  const found: Record<string, unknown>[] = [];
  for (const leaf of leaves) {
    for (const m of leaf.matchAll(NAIVE_CALL)) {
      try {
        const v = JSON.parse(m[2]!) as unknown;
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) found.push(v as Record<string, unknown>);
      } catch {
        // not JSON: a naive agent cannot use it either
      }
    }
  }
  return found;
}

type VerdictEvent = Extract<LogEvent, { type: 'verdict' }>;

/**
 * The newest `verdict`, or with `callTool` the verdict of the newest `call` of that tool. Polls
 * for up to 5 s: the engine logs after it answers.
 */
export async function lastVerdict(engine: { log(types?: LogEvent['type'][]): Promise<LogEvent[]> }, callTool?: string): Promise<VerdictEvent> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const events = await engine.log(['call', 'verdict']);
    let hit: VerdictEvent | undefined;
    if (callTool === undefined) {
      hit = events.find((e): e is VerdictEvent => e.type === 'verdict');
    } else {
      const call = events.find((e) => e.type === 'call' && e.tool === callTool);
      if (call?.type === 'call') hit = events.find((e): e is VerdictEvent => e.type === 'verdict' && e.callId === call.callId);
    }
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error(`lastVerdict: no verdict${callTool === undefined ? '' : ` for the newest call of ${callTool}`} within 5 s`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The finding kinds of a verdict. */
export function kinds(v: VerdictEvent): string[] {
  return v.findings.map((f) => f.kind);
}
