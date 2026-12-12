import { describe, expect, it } from 'vitest';
import * as d from '../../src/engine/decision-inputs';
import * as e from '../../src/engine/engine';

describe('decision inputs module', () => {
  it('engine.ts re-exports the moved builders', () => {
    expect(e.policyFor).toBe(d.policyFor);
    expect(e.decisionScope).toBe(d.decisionScope);
    expect(e.decisionInputFor).toBe(d.decisionInputFor);
    expect(e.isOpaque).toBe(d.isOpaque);
    expect(e.OPAQUE_PREFIX).toBe(d.OPAQUE_PREFIX);
  });
});
