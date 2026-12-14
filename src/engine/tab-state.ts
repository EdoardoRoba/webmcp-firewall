/**
 * Pure in-memory model of one tab: the tools registered in its documents, the tool outputs seen,
 * and the native tool lists each document reported. The worker keeps a `Map<tabId, TabState>`.
 * Proven liars are not kept here: they live in the engine's session store, so a reload keeps them.
 */
import type { InactiveReason, ToolSnapshot } from '../shared/types';
import type { TextSource } from './taint';

export interface Registration {
  regId: string;
  /** The definition as the page registered it, with the original (unstripped) description. */
  tool: ToolSnapshot;
  documentOrigin: string;
  documentId: string;
  frameId: number;
  script: string | null;
  thirdParty: boolean;
  /** The native registration succeeded; false for a rejected attempt (e.g. a name already taken). */
  ok: boolean;
  at: number;
  /** The hook stripped directive text from the description. */
  directive: boolean;
  /**
   * The firewall's own decoy (milestone 2), as the engine accepted it (frame 0, a DECOY_NAMES name,
   * decoys on). Counted as seen, but no tool of the site: never pinned, and left out of
   * firstPartyNames, liveTools, textSources and every look-alike comparison.
   */
  decoy?: boolean;
}

/** How many tool outputs are kept as taint sources. */
export const MAX_OUTPUTS = 50;
/** Each kept output text is cut to this many characters. */
export const MAX_OUTPUT_CHARS = 65_536;

const seenKey = (origin: string, name: string): string => `${origin}|${name}`;

export class TabState {
  registrations = new Map<string, Registration>();
  /** The last MAX_OUTPUTS outputs, oldest first, each text capped at MAX_OUTPUT_CHARS. Add with `addOutput`. */
  outputs: TextSource[] = [];
  inactive: { reason: InactiveReason; detail?: string } | null = null;
  /** The most recent inactive cause that fails open (Engine.markInactive); see StatusView.failOpen. */
  failOpen: { reason: InactiveReason; detail?: string } | null = null;
  counts = { allowed: 0, asked: 0, blocked: 0 };
  /** `${origin}|${name}` → number of live (ok) registrations the hook saw. Kept by add/removeRegistration. */
  seen = new Map<string, number>();
  /** The last `reconcile` of each document. */
  nativeByDoc = new Map<string, { origin: string; names: string[] }>();

  /** Stores the registration; an ok one also raises the seen count of its (origin, name). */
  addRegistration(r: Registration): void {
    const previous = this.registrations.get(r.regId);
    if (previous) this.addSeen(previous, -1);
    this.registrations.set(r.regId, r);
    this.addSeen(r, 1);
  }

  /** Drops the registration, its seen count, and one occurrence of its name from its document's native list. */
  removeRegistration(regId: string): void {
    const r = this.registrations.get(regId);
    if (!r) return;
    this.registrations.delete(regId);
    this.addSeen(r, -1);
    const native = this.nativeByDoc.get(r.documentId);
    if (native) {
      const i = native.names.indexOf(r.tool.name);
      if (i !== -1) native.names = native.names.filter((_, j) => j !== i);
    }
  }

  private addSeen(r: Registration, delta: 1 | -1): void {
    if (!r.ok) return;
    const key = seenKey(r.documentOrigin, r.tool.name);
    const n = (this.seen.get(key) ?? 0) + delta;
    if (n > 0) this.seen.set(key, n);
    else this.seen.delete(key);
  }

  /** Replaces that document's native tool list. */
  setNative(documentId: string, origin: string, names: string[]): void {
    this.nativeByDoc.set(documentId, { origin, names: [...names] });
  }

  /** Forgets that document's native tool list. */
  clearDoc(documentId: string): void {
    this.nativeByDoc.delete(documentId);
  }

  /** Keeps `s` as a taint source (text capped), dropping the oldest beyond MAX_OUTPUTS. */
  addOutput(s: TextSource): void {
    this.outputs.push({ ...s, text: s.text.slice(0, MAX_OUTPUT_CHARS) });
    if (this.outputs.length > MAX_OUTPUTS) this.outputs.splice(0, this.outputs.length - MAX_OUTPUTS);
  }

  /** Names the site's own scripts registered, or tried to, in documents of `origin` (decoys left out). */
  firstPartyNames(origin: string): Set<string> {
    const out = new Set<string>();
    for (const r of this.registrations.values()) if (!r.thirdParty && r.decoy !== true && r.documentOrigin === origin) out.add(r.tool.name);
    return out;
  }

  /** Successful registrations in documents of `origin` (decoys left out). */
  liveTools(origin: string): Registration[] {
    return [...this.registrations.values()].filter((r) => r.ok && r.decoy !== true && r.documentOrigin === origin);
  }

  /** Original descriptions of every live tool on the tab (decoys left out), then the kept outputs. */
  textSources(): TextSource[] {
    const out: TextSource[] = [];
    for (const r of this.registrations.values()) {
      if (!r.ok || r.decoy === true) continue;
      out.push({ kind: 'description', tool: r.tool.name, text: r.tool.description, untrusted: r.tool.annotations?.untrustedContentHint === true });
    }
    return out.concat(this.outputs);
  }

  /**
   * Names that the documents of `origin` hold natively more often than the hook saw them
   * registered: tools that bypassed the hook. Counts are merged across documents, so a frame realm
   * registering on its parent (seen from the frame, listed by the parent) is not reported.
   */
  unwrapped(origin: string): string[] {
    const native = new Map<string, number>();
    for (const entry of this.nativeByDoc.values()) {
      if (entry.origin !== origin) continue;
      for (const name of entry.names) native.set(name, (native.get(name) ?? 0) + 1);
    }
    return [...native].filter(([name, n]) => n > (this.seen.get(seenKey(origin, name)) ?? 0)).map(([name]) => name);
  }
}
