import { describe, expect, it } from 'vitest';
import {
  isTestCiEnv,
  isTestCoverageEnabled,
  isTruthyEnv,
  resolveTestMaxWorkers
} from './vitestWorkers';

describe('resolveTestMaxWorkers', () => {
  it('uses CPU - 1 in CI', () => {
    expect(resolveTestMaxWorkers({ isCI: true, cpuCount: 10 })).toBe(9);
  });

  it('uses half of the CPUs locally', () => {
    expect(resolveTestMaxWorkers({ isCI: false, cpuCount: 10 })).toBe(5);
    expect(resolveTestMaxWorkers({ isCI: false, cpuCount: 7 })).toBe(3);
  });

  it('always keeps at least one worker', () => {
    expect(resolveTestMaxWorkers({ isCI: true, cpuCount: 1 })).toBe(1);
    expect(resolveTestMaxWorkers({ isCI: false, cpuCount: 1 })).toBe(1);
    expect(resolveTestMaxWorkers({ isCI: false, cpuCount: 0 })).toBe(1);
  });

  it('prefers a valid explicit override', () => {
    expect(resolveTestMaxWorkers({ override: '8', isCI: false, cpuCount: 10 })).toBe(8);
    expect(resolveTestMaxWorkers({ override: '25%', isCI: true, cpuCount: 10 })).toBe('25%');
  });

  it('falls back to the environment default for an invalid override', () => {
    expect(resolveTestMaxWorkers({ override: 'invalid', isCI: true, cpuCount: 10 })).toBe(9);
    expect(resolveTestMaxWorkers({ override: '0', isCI: false, cpuCount: 10 })).toBe(5);
  });
});

describe('test coverage env helpers', () => {
  it('parses truthy env flags consistently', () => {
    expect(isTruthyEnv(undefined)).toBe(false);
    expect(isTruthyEnv('')).toBe(false);
    expect(isTruthyEnv('0')).toBe(false);
    expect(isTruthyEnv(' false ')).toBe(false);
    expect(isTruthyEnv('1')).toBe(true);
    expect(isTruthyEnv('true')).toBe(true);
  });

  it('enables coverage on CI or explicit FASTGPT_TEST_COVERAGE', () => {
    expect(isTestCiEnv({ CI: 'true' })).toBe(true);
    expect(isTestCiEnv({ CI: 'false' })).toBe(false);
    expect(isTestCoverageEnabled({})).toBe(false);
    expect(isTestCoverageEnabled({ CI: 'true' })).toBe(true);
    expect(isTestCoverageEnabled({ FASTGPT_TEST_COVERAGE: '1' })).toBe(true);
    expect(isTestCoverageEnabled({ CI: '0', FASTGPT_TEST_COVERAGE: 'false' })).toBe(false);
  });
});
