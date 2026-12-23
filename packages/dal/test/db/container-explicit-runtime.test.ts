import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineRepoToken, resolveRepoInstance } from '@fastgpt/dal/db/container';
import {
  closeDbRuntime,
  configureDbRuntime,
  DbRuntime,
  getDbRuntime
} from '@fastgpt/dal/db/runtime';

describe('@fastgpt/dal/db container explicit runtime resolution', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('reuses the per-runtime cache when resolving an explicit runtime', async () => {
    const mongoFactory = vi.fn(() => ({ kind: () => 'mongo' }));
    const token = defineRepoToken<{ kind: () => string }>('ExplicitRuntimeToken', {
      mongo: mongoFactory
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/app',
      fallbackMongo: { mainWriteUrl: 'mongodb://localhost:27017/fallback' }
    });

    const primaryResolution = resolveRepoInstance(token);
    const explicitResolution = resolveRepoInstance(token, getDbRuntime('mongo'));
    expect(primaryResolution).toBe(explicitResolution);
    expect(mongoFactory).toHaveBeenCalledTimes(1);

    const otherRuntime = new DbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://localhost:27017/other'
    });
    expect(resolveRepoInstance(token, otherRuntime)).not.toBe(primaryResolution);
    expect(mongoFactory).toHaveBeenCalledTimes(2);
  });
});
