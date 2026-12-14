import type { FindingKind, Outcome, PresetName } from '../shared/types';

/** The call outcome for each finding kind the presets rate. */
export type PresetTable = Record<Exclude<FindingKind, 'unwrapped-tool' | 'decoy-called' | 'canary-echo' | 'incomplete-input'>, Outcome>;

export interface Preset {
  name: PresetName;
  findings: PresetTable;
  /** Outcome when no finding applies, by whether the tool is read-only. */
  otherwise: { readOnly: Outcome; write: Outcome };
  outputFilter: 'off' | 'spotlight' | 'strip';
}

/**
 * Spec §6. `directive-description` is the call outcome; stripping the directive text always
 * happens in the hook, whatever the preset.
 */
export const PRESETS: Record<PresetName, Preset> = {
  balanced: {
    name: 'balanced',
    findings: {
      taint: 'block',
      'third-party-lookalike': 'block',
      'pin-changed-third-party': 'block',
      'pin-changed-first-party': 'ask',
      'foreign-url': 'block',
      'hidden-form': 'block',
      'directive-description': 'ask',
      consequential: 'ask',
      'proven-liar': 'block',
    },
    otherwise: { readOnly: 'allow', write: 'allow' },
    outputFilter: 'spotlight',
  },
  strict: {
    name: 'strict',
    findings: {
      taint: 'block',
      'third-party-lookalike': 'block',
      'pin-changed-third-party': 'block',
      'pin-changed-first-party': 'ask',
      'foreign-url': 'block',
      'hidden-form': 'block',
      'directive-description': 'block',
      consequential: 'ask',
      'proven-liar': 'block',
    },
    otherwise: { readOnly: 'allow', write: 'ask' },
    outputFilter: 'strip',
  },
  relaxed: {
    name: 'relaxed',
    findings: {
      taint: 'block',
      'third-party-lookalike': 'block',
      'pin-changed-third-party': 'ask',
      'pin-changed-first-party': 'allow',
      'foreign-url': 'ask',
      'hidden-form': 'ask',
      'directive-description': 'allow',
      consequential: 'allow',
      'proven-liar': 'ask',
    },
    otherwise: { readOnly: 'allow', write: 'allow' },
    outputFilter: 'off',
  },
};
