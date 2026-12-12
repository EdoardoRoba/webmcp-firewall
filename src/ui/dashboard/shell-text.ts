/** Shell strings that sections show too: kept apart so a section never imports the shell (no import cycle). */
export const READ_ONLY_NOTE = 'This section is part of Advanced mode. You can look at it here but not change anything. Switch to Advanced to use it.';

/** Shown in both modes while part of the organization's policy cannot be used (only in a browser that is or was managed). */
export const POLICY_NOTICE = "Part of your organization's policy could not be used. Where it can, the firewall keeps the last valid setting it read in this browser session.";
/** Added to POLICY_NOTICE only while the Policy section can be opened (settings readable). */
export const POLICY_NOTICE_SEE = 'See Advanced, Policy.';
/** Rules and Sites under the policy's `disableUserOverride`. */
export const USER_OVERRIDE_OFF = 'Your organization lets your rules and site choices only make the firewall stricter. A rule of yours that would allow more, or ask where the protection level blocks, is not used.';
/** Marks what `disableUserOverride` sets aside (still listed, not used), per kind. */
export const NOT_USED_TEXT = Object.freeze({
  rule: 'Not used: your organization lets your rules only make the firewall stricter.',
  site: 'Not used: your organization lets your site choices only make the firewall stricter.',
  grant: "Not used while your organization's policy is in force: you are asked each time instead.",
});
/** A draft the person had not saved, in a control the organization now sets. */
export const DRAFT_LOCKED = 'Your organization now sets this. Your unsaved change was not saved.';
