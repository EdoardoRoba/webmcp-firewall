/**
 * Optional: the organization's policy delivered for real, by Chrome's own Linux policy loader, with
 * no test seam set. Runs only on Linux with bubblewrap, when asked for
 * (`FIREWALL_POLICY_SANDBOX=bwrap npm run e2e:native -- e2e/policy-real.spec.ts`); everywhere else it
 * skips itself and says why. A skip is never a pass.
 *
 * How nothing on the machine is touched: Chrome runs inside a bubblewrap mount namespace whose root
 * is the machine's root bound read-only. Inside it, `/etc/opt` (and `/etc/chromium`, when the machine
 * has one) is an empty tmpfs, and a folder this test made under the OS temp dir is bound read-only
 * over each policy folder Chrome may read (`/etc/opt/chrome/policies/managed`,
 * `/etc/opt/chrome_for_testing/policies/managed`, `/etc/chromium/policies/managed`). Only the
 * profiles folder is writable. The test writes only into its own temp folder (checked before every
 * write) and never passes a path under `/etc` to a file-system call; it removes the folder at the end.
 * `--no-sandbox` (Chrome's own sandbox does not start inside bubblewrap) is used only here, with
 * localhost fixture pages only.
 *
 * Where it ran (OS and version only):
 * - macOS (Darwin 27.2), Task 10: SKIPPED, not Linux. Real delivery has not been run on any machine
 *   as of this commit.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import type { PolicyState } from '../src/engine/policy';
import { browserPath, launchWithExtension, PROFILES_DIR } from './support/browser';
import { EXT_DIR, until } from './support/fixtures';

const POLICY_DIRS_OPT = ['/etc/opt/chrome/policies/managed', '/etc/opt/chrome_for_testing/policies/managed'];
const POLICY_DIR_CHROMIUM = '/etc/chromium/policies/managed';

const bwrapOk = (args: string[]): boolean => spawnSync('bwrap', [...args, 'true'], { stdio: 'ignore', timeout: 10_000 }).status === 0;

/** Why this machine cannot run the test, or null. Runs nothing outside the checks it states. */
function sandboxProblem(): string | null {
  if (process.platform !== 'linux') return `real policy delivery runs only on Linux with bubblewrap (this is ${process.platform})`;
  if (process.env.FIREWALL_POLICY_SANDBOX !== 'bwrap') return 'set FIREWALL_POLICY_SANDBOX=bwrap to run real policy delivery under bubblewrap';
  // Fails when bwrap is missing, cannot make a namespace, or the machine has no /etc/opt to mount over.
  if (!bwrapOk(['--ro-bind', '/', '/', '--tmpfs', '/etc/opt'])) return '`bwrap --ro-bind / / --tmpfs /etc/opt true` did not exit 0 (bubblewrap missing, user namespaces off, or no /etc/opt)';
  if (browserPath() === null && !bwrapOk(['--ro-bind', '/', '/', '--tmpfs', '/etc/chromium'])) {
    return "Playwright's Chromium reads /etc/chromium/policies/managed and this machine has no /etc/chromium to mount over; use Chrome for Testing (npm run browser:install) or FIREWALL_CHROME";
  }
  return null;
}

const problem = sandboxProblem();

/** Throws unless `path` is inside the real OS temp dir. */
function assertInTmp(path: string): void {
  const root = realpathSync(tmpdir()) + sep;
  if (!realpathSync(path).startsWith(root)) throw new Error('refusing to write outside the OS temp dir');
}

const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

test('a policy file Chrome reads itself reaches the worker, and a change to it too @policy-real @slow', async () => {
  if (problem !== null) console.warn(`policy-real skipped: ${problem}`);
  test.skip(problem !== null, problem ?? '');
  test.setTimeout(120_000);

  const dir = mkdtempSync(join(tmpdir(), 'fw-policy-'));
  let context: Awaited<ReturnType<typeof launchWithExtension>>['context'] | null = null;
  try {
    chmodSync(dir, 0o700);
    assertInTmp(dir);
    const policyDir = join(dir, 'managed');
    mkdirSync(policyDir, { mode: 0o700 });
    assertInTmp(policyDir);

    const chrome = browserPath() ?? chromium.executablePath();
    const binds = POLICY_DIRS_OPT.flatMap((d) => ['--ro-bind', policyDir, d]);
    const chromiumBinds = bwrapOk(['--ro-bind', '/', '/', '--tmpfs', '/etc/chromium']) ? ['--tmpfs', '/etc/chromium', '--ro-bind', policyDir, POLICY_DIR_CHROMIUM] : [];
    const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--bind', PROFILES_DIR, PROFILES_DIR, '--tmpfs', '/etc/opt', ...binds, ...chromiumBinds, '--', chrome, '--no-sandbox'];
    const wrapper = join(dir, 'chrome-in-bwrap.sh');
    assertInTmp(dir);
    writeFileSync(wrapper, `#!/bin/sh\nexec bwrap ${args.map(quote).join(' ')} "$@"\n`, { mode: 0o700 });

    const launched = await launchWithExtension(EXT_DIR, { executablePath: wrapper });
    context = launched.context;
    const { extensionId } = launched;
    const swUrl = `chrome-extension://${extensionId}/sw.js`;
    const policy = async (): Promise<PolicyState> => {
      const live = context!.serviceWorkers().filter((w) => w.url() === swUrl);
      const w = live[live.length - 1] ?? (await context!.waitForEvent('serviceworker'));
      return w.evaluate(() => (globalThis as unknown as { __fwTest: { policy(): Promise<PolicyState> } }).__fwTest.policy());
    };

    /** Writes the policy file atomically (a temp file renamed in the same folder). */
    const writePolicy = (forExtension: unknown): void => {
      assertInTmp(policyDir);
      const tmp = join(policyDir, 'p.json.tmp');
      writeFileSync(tmp, JSON.stringify({ '3rdparty': { extensions: { [extensionId]: forExtension } } }), { mode: 0o600 });
      renameSync(tmp, join(policyDir, 'p.json'));
    };

    expect((await policy()).managed).toBe(false);
    writePolicy({ preset: 'strict' });
    const delivered = await until(async () => ((await policy()).managed ? true : undefined), 'policy delivered', 30_000);
    expect(delivered).toBe(true);
    expect((await policy()).policy.preset).toBe('strict');

    // The real onChanged path: a change to the file reaches the worker.
    writePolicy({ preset: 'relaxed' });
    await until(async () => ((await policy()).policy.preset === 'relaxed' ? true : undefined), 'the changed policy delivered', 30_000);
  } finally {
    await context?.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});
