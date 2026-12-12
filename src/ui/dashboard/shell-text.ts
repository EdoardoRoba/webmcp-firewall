/** Shell strings that sections show too: kept apart so a section never imports the shell (no import cycle). */
export const READ_ONLY_NOTE = 'This section is part of Advanced mode. You can look at it here but not change anything. Switch to Advanced to use it.';

/** Shown in both modes while part of the organization's policy cannot be used (only in a browser that is or was managed). */
export const POLICY_NOTICE = "Part of your organization's policy could not be used. Where it can, the firewall keeps the last valid setting it read in this browser session. See Advanced, Policy.";
/** Rules and Sites under the policy's `disableUserOverride`. */
export const USER_OVERRIDE_OFF = 'Your organization lets your own rules and site choices only make the firewall stricter. An Allow in them has no effect.';
/** Marks a stored rule, site choice or session allow that `disableUserOverride` sets aside: still listed, not used. */
export const NOT_USED_TEXT = 'Not used while your organization manages this: only rules that make things stricter apply.';
/** A draft the person had not saved, in a control the organization now sets. */
export const DRAFT_LOCKED = 'Your organization now sets this. Your unsaved change was not saved.';
