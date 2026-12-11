/**
 * The test "agent": the CDP WebMCP domain, as DevTools MCP and Puppeteer drive it (spike items 1
 * and 11). `WebMCP.enable` makes the browser report tools (`toolsAdded`, `toolsRemoved`, each with
 * a `frameId`); `WebMCP.invokeTool { frameId, toolName, input }` answers `{ invocationId }` at once
 * and the result comes later in `WebMCP.toolResponded { invocationId, status, output }`.
 *
 * A call made this way has no page frame on its stack, so the hook reports it as `external`
 * (full checks).
 */
import { BLOCK_PREFIX } from '../../src/shared/constants';
import { test, type CDPSession, type Frame, type Page } from '@playwright/test';

export interface AgentTool {
  frameId: string;
  name: string;
  description: string;
}

export interface AgentResult {
  /** CDP `toolResponded.status`: COMPLETED when the tool returned (a block string included). */
  status: string;
  output: unknown;
}

/** The `toolResponded.status` of a call that returned a value (checked in Chrome for Testing 158). */
export const COMPLETED = 'Completed';

interface ToolsEvent {
  tools?: { frameId?: string; name?: string; description?: string }[];
}

interface Responded {
  invocationId: string;
  status: string;
  output?: unknown;
  errorText?: string;
}

const POLL_MS = 25;
const FRAME_RETRY_MS = 2000;

export class CdpAgent {
  private readonly session: CDPSession;
  private readonly known = new Map<string, AgentTool>();
  private readonly responses = new Map<string, Responded>();
  private mainNavigations = 0;

  private constructor(session: CDPSession) {
    this.session = session;
  }

  /**
   * Attaches a CDP session to `target` and enables WebMCP (and Page, to forget tools of navigated
   * frames). A frame in another process (an out-of-process iframe, e.g. a sandboxed opaque frame)
   * is its own CDP target: attach to that Frame to see its tools.
   */
  static async attach(target: Page | Frame): Promise<CdpAgent> {
    const page = 'page' in target && typeof target.page === 'function' ? (target as Frame).page() : (target as Page);
    const session = await page.context().newCDPSession(target);
    const agent = new CdpAgent(session);
    // The CDP event names are not in Playwright's protocol types.
    const on = (event: string, fn: (e: never) => void): void => void session.on(event as never, fn);
    on('WebMCP.toolsAdded', (e: ToolsEvent) => {
      for (const t of e.tools ?? []) {
        if (typeof t.frameId !== 'string' || typeof t.name !== 'string') continue;
        agent.known.set(`${t.frameId}|${t.name}`, { frameId: t.frameId, name: t.name, description: t.description ?? '' });
      }
    });
    on('WebMCP.toolsRemoved', (e: ToolsEvent) => {
      for (const t of e.tools ?? []) agent.known.delete(`${t.frameId}|${t.name}`);
    });
    on('WebMCP.toolResponded', (e: Responded) => void agent.responses.set(e.invocationId, e));
    // A navigated or detached frame's tools are gone; its new document reports its own.
    on('Page.frameNavigated', (e: { frame: { id: string; parentId?: string } }) => {
      if (e.frame.parentId === undefined) agent.mainNavigations++;
      agent.forgetFrame(e.frame.id);
    });
    on('Page.frameDetached', (e: { frameId: string }) => agent.forgetFrame(e.frameId));
    await session.send('Page.enable' as never);
    await session.send('WebMCP.enable' as never);
    return agent;
  }

  private forgetFrame(frameId: string): void {
    for (const [key, t] of this.known) if (t.frameId === frameId) this.known.delete(key);
  }

  /** Main-frame navigations this session has seen: shows the session still receives events. */
  navigations(): number {
    return this.mainNavigations;
  }

  tools(): AgentTool[] {
    return [...this.known.values()];
  }

  async waitForTool(name: string, pred: (t: AgentTool) => boolean = () => true, timeoutMs = 5000): Promise<AgentTool> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.tools().find((t) => t.name === name && pred(t));
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`agent: tool ${name} not reported within ${timeoutMs} ms (have: ${this.tools().map((t) => t.name).join(', ')})`);
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  /** Invokes a tool and waits for its response. `frameId` defaults to the frame that reported `name`. */
  async invoke(name: string, input: Record<string, unknown>, opts: { frameId?: string; timeoutMs?: number } = {}): Promise<AgentResult> {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const invocationId = await this.start(name, input, opts.frameId);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = this.responses.get(invocationId);
      if (r) {
        this.responses.delete(invocationId);
        return { status: r.status, output: r.output ?? r.errorText };
      }
      if (Date.now() > deadline) throw new Error(`agent: no response from ${name} within ${timeoutMs} ms`);
      await new Promise((res) => setTimeout(res, POLL_MS));
    }
  }

  /**
   * Sends invokeTool. A frame the browser reported a tool for can still be unknown to the WebMCP
   * agent for a moment (seen once with a srcdoc frame that just committed: "No frame for given id
   * found"). Only when the caller did not pin a frame, that error is retried for up to
   * FRAME_RETRY_MS, re-reading the tool's frame; each retry is recorded as a test annotation
   * (`agent-frame-retry`) so it shows in the report.
   */
  private async start(name: string, input: Record<string, unknown>, pinnedFrame: string | undefined): Promise<string> {
    const deadline = Date.now() + FRAME_RETRY_MS;
    for (;;) {
      const frameId = pinnedFrame ?? (await this.waitForTool(name)).frameId;
      try {
        const r = (await this.session.send('WebMCP.invokeTool' as never, { frameId, toolName: name, input } as never)) as { invocationId: string };
        return r.invocationId;
      } catch (e) {
        const retry = pinnedFrame === undefined && e instanceof Error && e.message.includes('No frame for given id') && Date.now() <= deadline;
        if (!retry) throw e;
        test.info().annotations.push({ type: 'agent-frame-retry', description: `${name} in frame ${frameId}: ${e.message}` });
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    }
  }

  async detach(): Promise<void> {
    await this.session.detach().catch(() => undefined);
  }
}

/** A CDP tool output as text: a string as is, `''` for `[]` (a navigating form submit), else JSON. */
export function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output) && output.length === 0) return '';
  if (output === undefined || output === null) return '';
  return JSON.stringify(output);
}

/** Asserts the call returned (status COMPLETED, it did not throw) and returned a block string. */
export function blockedOutput(r: AgentResult): string {
  if (r.status !== COMPLETED) throw new Error(`agent: expected a completed call that returned a block string, got status ${r.status}: ${outputText(r.output)}`);
  const out = outputText(r.output);
  if (!out.startsWith(BLOCK_PREFIX)) throw new Error(`agent: expected a block string, got: ${out}`);
  return out;
}
