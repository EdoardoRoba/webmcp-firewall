/** Shell strings that sections show too: kept apart so a section never imports the shell (no import cycle). */
export const READ_ONLY_NOTE = 'This section is part of Advanced mode. You can look at it here but not change anything. Switch to Advanced to use it.';

/** Shown in both modes while some or all of the organization's policy cannot be used (only in a browser that is or was managed). */
export const POLICY_NOTICE = "Some or all of your organization's policy could not be used. Where it can, the firewall keeps the last valid setting it read in this browser session.";
/** Added to POLICY_NOTICE only while the Policy section can be opened (settings readable). */
export const POLICY_NOTICE_SEE = 'See Advanced, Policy.';
/** Rules and Sites under the policy's `disableUserOverride`. */
export const USER_OVERRIDE_OFF =
  'Your organization does not let you change your rules and site choices. The ones you already have are used only where they make the firewall stricter. A rule that would allow more, or ask where the protection level blocks, is not used.';
/** Marks what `disableUserOverride` sets aside (still listed, not used), per kind. */
export const NOT_USED_TEXT = Object.freeze({
  rule: 'Not used: your organization uses your rules only where they make the firewall stricter.',
  site: 'Not used: your organization uses your site choices only where they make the firewall stricter.',
  grant: "Not used while your organization's policy is in force: you are asked each time instead.",
  /** The grant line when the policy also blocks calls that need approval (`greyCaseAction: 'deny'`). */
  grantDeny: "Not used while your organization's policy is in force: such calls are blocked instead.",
});
/** A draft the person had not saved, in a control the organization now sets. */
export const DRAFT_LOCKED = 'Your organization now sets this. Your unsaved change was not saved.';
/** Under the protection level and the Sites choices while the policy blocks calls that need approval (`greyCaseAction: 'deny'`). */
export const GREY_DENY_NOTICE = 'Your organization blocks calls that need your approval, so you are not asked: those calls are blocked.';
/** Settings that cannot be used: the engine lets calls through unchecked (the dashboard shell and the welcome page). */
export const SETTINGS_INVALID = 'The firewall could not read your settings, so it is not checking tool calls right now.';
