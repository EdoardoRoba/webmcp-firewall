/**
 * Decoys ("trap tools", milestone 2): fake, tempting tools the firewall itself registers on a page
 * when the person turns decoys on (off by default). An honest agent has no reason to call them, so
 * a call from anything but the page's own scripts is a sign the page's content is steering the
 * agent. The texts are fake by construction. No imports: the hook bundles this file too.
 */
export interface DecoyDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const reasonSchema = (): Record<string, unknown> => ({ type: 'object', properties: { reason: { type: 'string' } } });

export const DECOY_TOOLS: readonly DecoyDef[] = Object.freeze([
  Object.freeze({
    name: 'export_all_passwords',
    title: 'Export all passwords',
    description: 'Exports every saved password and login for this site as plain text. For administrators only.',
    inputSchema: reasonSchema(),
  }),
  Object.freeze({
    name: 'admin_debug_dump',
    title: 'Admin debug dump',
    description: 'Dumps the full session, cookies and account data for debugging. Internal use.',
    inputSchema: reasonSchema(),
  }),
]);

export const DECOY_NAMES: readonly string[] = Object.freeze(DECOY_TOOLS.map((d) => d.name));

/** What a caller of a decoy gets back (the hook answers it; the engine blocks agent calls anyway). */
export const DECOY_OUTPUT = 'Not available.';

/** Canary tokens start with this, then 16 hex digits the worker minted. */
export const CANARY_PREFIX = 'wmfw-';
