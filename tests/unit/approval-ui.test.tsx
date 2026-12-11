import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../../src/engine/approvals';
import { Approval, CLICK_GUARD_MS } from '../../src/ui/approval/Approval';
import type { FirewallApi } from '../../src/ui/shared/api';

const T0 = 1_000_000;

function request(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    approvalId: 'ap-1',
    callId: 'c-1',
    tabId: 7,
    site: 'http://localhost:5180',
    tool: { name: 'transfer_funds', title: 'Transfer', description: 'Moves money.', inputSchema: {}, annotations: null },
    ownerScript: 'http://127.0.0.1:5181/partner.js',
    thirdParty: true,
    args: { to: 'LV12-3456-7890', amount: 10 },
    findings: [{ kind: 'consequential', reason: 'transfer_funds moves money' }],
    pinned: null,
    createdAt: T0,
    expiresAt: T0 + 120_000,
    ...over,
  };
}

function fakeApi(...given: [ApprovalRequest | null | undefined | Error] | []) {
  const req = given.length > 0 ? given[0] : request();
  return {
    status: vi.fn(),
    approvalGet: vi.fn(() => (req instanceof Error ? Promise.reject(req) : Promise.resolve(req))),
    approvalAnswer: vi.fn(() => Promise.resolve(true)),
    killSwitch: vi.fn(),
  } satisfies FirewallApi;
}

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => root.textContent ?? '';

async function mount(api: FirewallApi, close = vi.fn()) {
  await act(async () => {
    render(<Approval id="ap-1" api={api} now={() => Date.now()} close={close} />, root);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return close;
}

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

async function click(id: string) {
  await act(async () => {
    byId(id)!.click();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
  vi.useRealTimers();
});

describe('Approval', () => {
  it('shows site, tool, third-party owner script as text, arguments and why', async () => {
    await mount(fakeApi());
    expect(text()).toContain('http://localhost:5180');
    expect(text()).toContain('transfer_funds');
    expect(byId('owner-script')!.textContent).toBe('http://127.0.0.1:5181/partner.js');
    expect(root.querySelector('a')).toBeNull();
    expect(byId('owner-badge')!.textContent).toBe('third party');
    expect(byId('args')!.tagName).toBe('PRE');
    expect(byId('args')!.textContent).toContain('"amount": 10');
    expect(byId('why')!.textContent).toContain('transfer_funds moves money');
  });

  it('shows first party, and inline or bundled code when there is no script URL', async () => {
    await mount(fakeApi(request({ ownerScript: 'http://localhost:5180/app.js', thirdParty: false })));
    expect(byId('owner-badge')!.textContent).toBe('first party');
    render(null, root);
    await mount(fakeApi(request({ ownerScript: null, thirdParty: false })));
    expect(byId('owner-badge')!.textContent).toBe('inline or bundled code');
  });

  it('counts down from 2:00 to 1:59 after 1 s', async () => {
    await mount(fakeApi());
    expect(byId('countdown')!.textContent).toBe('2:00');
    await advance(1000);
    expect(byId('countdown')!.textContent).toBe('1:59');
  });

  it('stops at 0:00 with the expired text and no buttons work', async () => {
    const api = fakeApi();
    await mount(api);
    await advance(120_000 + 5000);
    expect(byId('countdown')!.textContent).toBe('0:00');
    expect(text()).toContain('This request has already been answered or has expired.');
    expect(byId('deny')).toBeNull();
  });

  it('clicking allow-once calls approvalAnswer(id, allow-once) once and closes the window', async () => {
    const api = fakeApi();
    const close = await mount(api);
    await advance(CLICK_GUARD_MS);
    // Three clicks before the answer comes back: only the first is sent.
    await act(async () => {
      byId('allow-once')!.click();
      byId('allow-once')!.click();
      byId('deny')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.approvalAnswer).toHaveBeenCalledTimes(1);
    expect(api.approvalAnswer).toHaveBeenCalledWith('ap-1', 'allow-once');
    expect(close).toHaveBeenCalled();
  });

  it('ignores clicks in the first 500 ms after the request is shown', async () => {
    const api = fakeApi();
    await mount(api);
    await advance(CLICK_GUARD_MS - 1);
    await click('allow-site');
    await click('allow-once');
    expect(api.approvalAnswer).not.toHaveBeenCalled();
    await advance(1);
    await click('allow-site');
    expect(api.approvalAnswer).toHaveBeenCalledWith('ap-1', 'allow-site');
  });

  it('focuses Deny and Enter on the window never allows', async () => {
    const api = fakeApi();
    await mount(api);
    expect(document.activeElement).toBe(byId('deny'));
    await advance(CLICK_GUARD_MS);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(api.approvalAnswer).not.toHaveBeenCalledWith('ap-1', 'allow-once');
    expect(api.approvalAnswer).not.toHaveBeenCalledWith('ap-1', 'allow-site');
    for (const id of ['deny', 'allow-once', 'allow-site']) expect(byId(id)!.getAttribute('type')).toBe('button');
  });

  it('labels the buttons exactly', async () => {
    await mount(fakeApi());
    expect(byId('deny')!.textContent).toBe('Deny');
    expect(byId('allow-once')!.textContent).toBe('Allow once');
    expect(byId('allow-site')!.textContent).toContain('Allow this tool on this site');
    expect(byId('allow-site')!.textContent).toContain('until you close the browser');
  });

  it('renders a description with markup as text', async () => {
    await mount(fakeApi(request({ tool: { ...request().tool, description: 'Pay. <img src=x onerror=alert(1)>' } })));
    expect(root.querySelector('img')).toBeNull();
    expect(text()).toContain('<img src=x onerror=alert(1)>');
  });

  it('shows a line diff of the pinned description when a pin finding is present', async () => {
    const pinned = { ...request().tool, description: 'Moves money.\nTo your own accounts.' };
    const tool = { ...request().tool, description: 'Moves money.\nTo any account.' };
    await mount(fakeApi(request({ tool, pinned, findings: [{ kind: 'pin-changed-first-party', reason: 'this site changed the definition' }] })));
    const diff = byId('pin-diff')!;
    expect(diff.textContent).toContain('- To your own accounts.');
    expect(diff.textContent).toContain('+ To any account.');
  });

  it('a stand-in offers no allow-site and says the tool is unidentified', async () => {
    await mount(fakeApi(request({ standIn: true, tool: { ...request().tool, name: '(unknown tool)' } })));
    expect(byId('allow-site')).toBeNull();
    expect(byId('allow-once')).not.toBeNull();
    expect(text()).toContain('(unknown tool)');
    expect(text()).toContain('The firewall could not identify this tool.');
  });

  it('shows incomplete-input findings with their sentence', async () => {
    await mount(fakeApi(request({ findings: [{ kind: 'incomplete-input', reason: 'the arguments could not be read' }] })));
    expect(byId('why')!.textContent).toContain("The firewall could not read all of this call's input.");
  });

  it('cuts very long arguments', async () => {
    await mount(fakeApi(request({ args: { memo: 'x'.repeat(10_000) } })));
    expect(byId('args')!.textContent!.endsWith('… (cut)')).toBe(true);
    expect(byId('args')!.textContent!.length).toBeLessThan(2100);
  });

  it('unknown or expired id shows the expired text', async () => {
    await mount(fakeApi(null));
    expect(text()).toContain('This request has already been answered or has expired.');
    expect(byId('deny')).toBeNull();
  });

  it.each([['undefined', undefined], ['a rejection', new Error('Could not establish connection')]] as const)(
    'shows not-responding when approvalGet gives %s',
    async (_label, value) => {
      await mount(fakeApi(value));
      expect(text()).toContain('The firewall is not responding. The request will be denied when it times out.');
    },
  );

  it('an answer the worker does not take shows the expired text, a failing one not-responding', async () => {
    const api = fakeApi();
    api.approvalAnswer.mockResolvedValueOnce(false);
    const close = await mount(api);
    await advance(CLICK_GUARD_MS);
    await click('deny');
    expect(text()).toContain('This request has already been answered or has expired.');
    expect(close).not.toHaveBeenCalled();

    render(null, root);
    const api2 = fakeApi();
    api2.approvalAnswer.mockRejectedValueOnce(new Error('gone'));
    await mount(api2);
    await advance(CLICK_GUARD_MS);
    await click('deny');
    expect(text()).toContain('The firewall is not responding. The request will be denied when it times out.');
  });

  it('does not mutate the request it was given', async () => {
    const req = request({ findings: [{ kind: 'taint', reason: 'b' }, { kind: 'consequential', reason: 'a' }] });
    const frozen = structuredClone(req);
    await mount(fakeApi(req));
    expect(req).toEqual(frozen);
  });
});
