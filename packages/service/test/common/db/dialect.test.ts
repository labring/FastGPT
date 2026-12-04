import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  env: {
    DB_DIALECT: 'mongo' as 'mongo' | 'oceanbase'
  },
  getConfiguredDbRuntime: vi.fn<() => { dialect: 'mongo' | 'oceanbase' } | undefined>()
}));

vi.mock('@fastgpt/service/env', () => ({ serviceEnv: mocks.env }));
vi.mock('@fastgpt/dal/db/runtime', () => ({
  getConfiguredDbRuntime: mocks.getConfiguredDbRuntime
}));

import { getPrimaryDbDialect, isOceanBasePrimaryDialect } from '@fastgpt/service/common/db/dialect';

describe('DB primary dialect resolution', () => {
  beforeEach(() => {
    mocks.env.DB_DIALECT = 'mongo';
    mocks.getConfiguredDbRuntime.mockReset().mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prefers configured DbRuntime dialect when initialized', () => {
    mocks.env.DB_DIALECT = 'mongo';
    mocks.getConfiguredDbRuntime.mockReturnValue({ dialect: 'oceanbase' });

    expect(getPrimaryDbDialect()).toBe('oceanbase');
    expect(isOceanBasePrimaryDialect()).toBe(true);
  });

  it('falls back to serviceEnv.DB_DIALECT before DbRuntime initialization', () => {
    mocks.getConfiguredDbRuntime.mockReturnValue(undefined);
    mocks.env.DB_DIALECT = 'oceanbase';

    expect(getPrimaryDbDialect()).toBe('oceanbase');
    expect(isOceanBasePrimaryDialect()).toBe(true);

    mocks.env.DB_DIALECT = 'mongo';
    expect(getPrimaryDbDialect()).toBe('mongo');
    expect(isOceanBasePrimaryDialect()).toBe(false);
  });
});
