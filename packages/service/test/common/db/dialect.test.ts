import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  env: {
    DB_DIALECT: 'mongo' as 'mongo' | 'oceanbase'
  },
  getConfiguredDbRuntime:
    vi.fn<(dialect?: 'mongo' | 'oceanbase') => { dialect: 'mongo' | 'oceanbase' } | undefined>()
}));

vi.mock('@fastgpt/service/env', () => ({ serviceEnv: mocks.env }));
vi.mock('@fastgpt/dal/db/runtime', () => ({
  getConfiguredDbRuntime: mocks.getConfiguredDbRuntime
}));

import {
  getPrimaryDbDialect,
  hasLegacyMongoSource,
  isOceanBasePrimaryDialect
} from '@fastgpt/service/common/db/dialect';

describe('DB primary dialect resolution', () => {
  beforeEach(() => {
    mocks.env.DB_DIALECT = 'mongo';
    mocks.getConfiguredDbRuntime.mockReset().mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('prefers configured DbRuntime dialect when initialized', () => {
    mocks.env.DB_DIALECT = 'mongo';
    mocks.getConfiguredDbRuntime.mockImplementation((dialect) =>
      dialect === undefined || dialect === 'oceanbase' ? { dialect: 'oceanbase' } : undefined
    );

    expect(getPrimaryDbDialect()).toBe('oceanbase');
    expect(isOceanBasePrimaryDialect()).toBe(true);
    expect(hasLegacyMongoSource()).toBe(false);
  });

  it('treats hybrid OceanBase with fallbackMongo as having a legacy Mongo source', () => {
    mocks.env.DB_DIALECT = 'oceanbase';
    mocks.getConfiguredDbRuntime.mockImplementation((dialect) =>
      dialect === 'mongo' ? { dialect: 'mongo' } : { dialect: 'oceanbase' }
    );

    expect(getPrimaryDbDialect()).toBe('oceanbase');
    expect(isOceanBasePrimaryDialect()).toBe(true);
    expect(hasLegacyMongoSource()).toBe(true);
  });

  it('falls back to serviceEnv.DB_DIALECT and explicit MONGODB_URI before DbRuntime initialization', () => {
    mocks.getConfiguredDbRuntime.mockReturnValue(undefined);
    mocks.env.DB_DIALECT = 'oceanbase';
    vi.stubEnv('MONGODB_URI', '');

    expect(getPrimaryDbDialect()).toBe('oceanbase');
    expect(isOceanBasePrimaryDialect()).toBe(true);
    expect(hasLegacyMongoSource()).toBe(false);

    vi.stubEnv('MONGODB_URI', 'mongodb://legacy:27017/fastgpt');
    expect(hasLegacyMongoSource()).toBe(true);

    mocks.env.DB_DIALECT = 'mongo';
    vi.stubEnv('MONGODB_URI', '');
    expect(getPrimaryDbDialect()).toBe('mongo');
    expect(isOceanBasePrimaryDialect()).toBe(false);
    expect(hasLegacyMongoSource()).toBe(true);
  });
});
