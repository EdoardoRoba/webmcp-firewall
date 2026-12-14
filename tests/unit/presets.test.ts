import { PRESETS, type PresetTable } from '../../src/engine/presets';
import type { FindingKind, PresetName } from '../../src/shared/types';

const RATED_KINDS: Exclude<FindingKind, 'unwrapped-tool' | 'decoy-called' | 'canary-echo' | 'incomplete-input'>[] = [
  'taint',
  'third-party-lookalike',
  'pin-changed-third-party',
  'pin-changed-first-party',
  'foreign-url',
  'hidden-form',
  'directive-description',
  'consequential',
  'proven-liar',
];
const NAMES: PresetName[] = ['relaxed', 'balanced', 'strict'];

test('balanced matches the spec table', () => {
  const expected: PresetTable = {
    taint: 'block',
    'third-party-lookalike': 'block',
    'pin-changed-third-party': 'block',
    'pin-changed-first-party': 'ask',
    'foreign-url': 'block',
    'hidden-form': 'block',
    'directive-description': 'ask',
    consequential: 'ask',
    'proven-liar': 'block',
  };
  expect(PRESETS.balanced.findings).toEqual(expected);
  expect(PRESETS.balanced.otherwise).toEqual({ readOnly: 'allow', write: 'allow' });
  expect(PRESETS.balanced.outputFilter).toBe('spotlight');
});

test('strict matches the spec table', () => {
  const expected: PresetTable = {
    taint: 'block',
    'third-party-lookalike': 'block',
    'pin-changed-third-party': 'block',
    'pin-changed-first-party': 'ask',
    'foreign-url': 'block',
    'hidden-form': 'block',
    'directive-description': 'block',
    consequential: 'ask',
    'proven-liar': 'block',
  };
  expect(PRESETS.strict.findings).toEqual(expected);
  expect(PRESETS.strict.otherwise).toEqual({ readOnly: 'allow', write: 'ask' });
  expect(PRESETS.strict.outputFilter).toBe('strip');
});

test('relaxed matches the spec table', () => {
  const expected: PresetTable = {
    taint: 'block',
    'third-party-lookalike': 'block',
    'pin-changed-third-party': 'ask',
    'pin-changed-first-party': 'allow',
    'foreign-url': 'ask',
    'hidden-form': 'ask',
    'directive-description': 'allow',
    consequential: 'allow',
    'proven-liar': 'ask',
  };
  expect(PRESETS.relaxed.findings).toEqual(expected);
  expect(PRESETS.relaxed.otherwise).toEqual({ readOnly: 'allow', write: 'allow' });
  expect(PRESETS.relaxed.outputFilter).toBe('off');
});

test('every rated finding kind has an entry in every preset, and only those', () => {
  for (const name of NAMES) {
    expect(PRESETS[name].name).toBe(name);
    expect(Object.keys(PRESETS[name].findings).sort()).toEqual([...RATED_KINDS].sort());
  }
});

test('taint and third-party lookalikes are blocked in every preset', () => {
  for (const name of NAMES) {
    expect(PRESETS[name].findings.taint).toBe('block');
    expect(PRESETS[name].findings['third-party-lookalike']).toBe('block');
  }
});
