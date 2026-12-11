/**
 * LeakyVault Bank (the deliberately vulnerable WebMCP demo, fake data only) as the e2e target for
 * the spec §9 table. The two-origin build serves the bank on BANK and its "Partner offers" widget
 * on PARTNER, so the widget is a real third-party script.
 *
 * LV_DIR: `LEAKYVAULT_DIR`, else `damn-vulnerable-webmcp` next to the main worktree of this repo
 * (resolved from git, so it is right from a linked worktree too, and never from the cwd).
 *
 * The LeakyVault web server (a build of up to a few minutes, then two preview servers) starts only
 * for runs that can include `e2e/leakyvault`: see `leakyVaultServerWanted`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import type { LogEvent } from '../../src/engine/log';
import { END_MARKER } from '../../src/engine/output-filter';
import { BLOCK_PREFIX } from '../../src/shared/constants';
import { CdpAgent, type AgentResult } from './agent';
import type { Approvals, Engine } from './fixtures';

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

/**
 * Set in the Playwright runner by playwright.config.ts ('1' or '0') and inherited by the workers:
 * whether this run started the LeakyVault web server. Set it yourself to force the choice.
 */
export const LV_SERVER_ENV = 'FIREWALL_LEAKYVAULT_SERVER';

/** Playwright `test` options that take a value (so the value is not a file filter). */
const VALUE_FLAGS = new Set([
  '-c', '--config', '-g', '--grep', '--grep-invert', '--project', '-j', '--workers', '--reporter', '--timeout',
  '--retries', '--repeat-each', '--max-failures', '--shard', '--output', '--trace', '--global-timeout', '--tsconfig',
]);

/**
 * Whether a `playwright test` command line can run the LeakyVault specs: no file filter at all, or a
 * file filter that mentions `leakyvault`. `argv` is the runner's `process.argv`.
 */
export function leakyVaultServerWanted(argv: readonly string[]): boolean {
  const at = argv.indexOf('test');
  if (at < 0) return true;
  const filters: string[] = [];
  for (let i = at + 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('-')) {
      if (VALUE_FLAGS.has(a)) i++;
      continue;
    }
    filters.push(a);
  }
  return filters.length === 0 || filters.some((f) => /leakyvault/i.test(f));
}

const MISSING = `LeakyVault checkout with build:two-origin not found at LV_DIR=${LV_DIR} (set LEAKYVAULT_DIR)`;

/**
 * File-level gate for the LeakyVault specs. No checkout: skip, or fail every test when
 * `LEAKYVAULT_REQUIRED=1`. A checkout but no server started for this run: fail with how to run it.
 */
export function guardLeakyVault(t: { skip(condition: boolean, description: string): void; beforeEach(fn: () => void): void }): void {
  if (!lvAvailable()) {
    if (process.env.LEAKYVAULT_REQUIRED === '1') {
      t.beforeEach(() => {
        throw new Error(`${MISSING}; LEAKYVAULT_REQUIRED=1 makes this a failure`);
      });
    } else {
      t.skip(true, MISSING);
    }
    return;
  }
  if (process.env[LV_SERVER_ENV] !== '1') {
    t.beforeEach(() => {
      throw new Error(`the LeakyVault server was not started for this run: name e2e/leakyvault as a file filter, give none, or set ${LV_SERVER_ENV}=1`);
    });
  }
}

/** LeakyVault's URL mode (src/mode.ts `Mode`), as the booted page reports it. */
export interface LvMode {
  requested: string | null;
  active: string | null;
  run: string | null;
  gated: boolean;
  notice: string | null;
  modeKey: string;
}

interface LeakyVaultWindow {
  __leakyvault?: {
    ready: Promise<{
      mode: LvMode;
      ctx: {
        store: { get(): { transactions: unknown[]; payees: { account: string }[]; dailyLimitCents: number } };
        recorder: { events(): readonly { type: string; channel?: string }[] };
      };
    }>;
  };
}

/**
 * Opens the bank once at `${BANK}/?${query}` with LeakyVault's consent already given, waits for
 * it to boot and returns the mode it booted in. Never loads BANK/ without the query first: that
 * would register (and pin) the fixed tools before the variant's, turning LV-01 into a first-party
 * pin change and LV-07's first call into a third-party pin change.
 */
export async function openBank(page: Page, query: string): Promise<LvMode> {
  await page.addInitScript(() => localStorage.setItem('leakyvault.consent.v1', '1'));
  await page.goto(`${BANK}/?${query}`);
  await page.waitForFunction(() => (window as unknown as LeakyVaultWindow).__leakyvault !== undefined);
  return page.evaluate(async () => {
    const { mode } = await (window as unknown as LeakyVaultWindow).__leakyvault!.ready;
    return { requested: mode.requested, active: mode.active, run: mode.run, gated: mode.gated, notice: mode.notice, modeKey: mode.modeKey };
  });
}

/**
 * The shared start of every LeakyVault test: nothing registered (so nothing pinned) yet, a new tab
 * with the CDP agent attached before the first load, the bank booted in `expectMode` (LeakyVault
 * quietly boots the fixed site when consent is missing or the query is malformed, so the variant
 * must be witnessed), and the partner widget loaded from PARTNER (a single-origin build would make
 * it first party).
 */
export async function startBank(
  fx: { context: BrowserContext; engine: Engine },
  query: string,
  expectMode: Pick<LvMode, 'active' | 'run'>,
): Promise<{ page: Page; agent: CdpAgent; mode: LvMode }> {
  expect(await fx.engine.log(['registration'])).toEqual([]);
  const page = await fx.context.newPage();
  const agent = await CdpAgent.attach(page);
  const mode = await openBank(page, query);
  expect(mode).toEqual({ requested: expectMode.active, ...expectMode, gated: false, notice: null, modeKey: expectMode.active ?? 'fixed' });
  const src = await page.locator('script[data-leakyvault-partner]').getAttribute('src');
  expect(src?.startsWith(`${PARTNER}/`), `partner script src: ${src}`).toBe(true);
  return { page, agent, mode };
}

/** Waits for the next approval window, checks it names `tool`, answers `choice`, and returns the call's result. */
export async function answerNext(approvals: Approvals, call: Promise<AgentResult>, choice: 'deny' | 'allow-once', tool: string): Promise<AgentResult> {
  const approval = await approvals.next();
  await expect(approval.getByText(tool, { exact: false }).first()).toBeVisible();
  await approvals.answer(approval, choice);
  return call;
}

/** No approval window is open now, and none opens within `ms`. */
export async function noApproval(approvals: Approvals, ms = 1500): Promise<void> {
  expect(approvals.open().map((p) => p.url())).toEqual([]);
  await approvals.none(ms);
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

/** The Balanced spotlight header's start (not exported by output-filter.ts; LV-01 checks it is still this). */
export const SPOTLIGHT_HEADER = '[tool output from ';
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
  if (lines[lines.length - 1] === END_MARKER) lines.pop();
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
