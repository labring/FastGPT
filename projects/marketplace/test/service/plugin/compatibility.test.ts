import { describe, expect, it, vi } from 'vitest';

const loggerMocks = vi.hoisted(() => ({
  warning: vi.fn()
}));

vi.mock('@/service/logger', () => ({
  LogCategories: {
    MODULE: {
      API: 'api'
    }
  },
  getLogger: () => loggerMocks
}));

import {
  isMarketplaceIndexCompatible,
  resolveMarketplaceClientCompatibility,
  selectMarketplacePluginIndex
} from '../../../src/service/plugin/compatibility';

describe('marketplace plugin compatibility resolver', () => {
  it('resolves missing, wildcard, valid, and invalid headers', () => {
    loggerMocks.warning.mockReset();

    expect(resolveMarketplaceClientCompatibility({ headers: {} })).toEqual({
      mode: 'legacy',
      serverVersion: '1.3.2'
    });

    expect(
      resolveMarketplaceClientCompatibility({
        headers: { 'x-fastgpt-plugin-version': '*' }
      })
    ).toEqual({
      mode: 'all'
    });

    expect(
      resolveMarketplaceClientCompatibility({
        headers: { 'x-fastgpt-plugin-version': 'v1.4.0-beta1' }
      })
    ).toEqual({
      mode: 'versioned',
      serverVersion: '1.4.0-beta1'
    });

    expect(
      resolveMarketplaceClientCompatibility({
        headers: { 'x-fastgpt-plugin-version': 'not-a-semver' }
      })
    ).toEqual({
      mode: 'legacy',
      serverVersion: '1.3.2'
    });
    expect(loggerMocks.warning).toHaveBeenCalledTimes(1);
  });

  it('selects highest compatible version or handles all-incompatible according to mode', () => {
    const sortedIndexes = [
      { version: '2.0.0', engines: { pluginServer: '>=1.5.0' } },
      { version: '1.5.0', engines: { pluginServer: '>=1.4.0' } },
      { version: '1.0.0' }
    ];

    expect(
      selectMarketplacePluginIndex({
        sortedIndexes,
        client: { mode: 'all' }
      })
    ).toEqual({
      index: sortedIndexes[0],
      compatible: true,
      isLatestVersion: true,
      latestVersion: '2.0.0'
    });

    expect(
      selectMarketplacePluginIndex({
        sortedIndexes,
        client: { mode: 'versioned', serverVersion: '1.4.0-beta1' }
      })
    ).toEqual({
      index: sortedIndexes[1],
      compatible: true,
      isLatestVersion: false,
      latestVersion: '2.0.0'
    });

    const onlyNewIndexes = [{ version: '2.0.0', engines: { pluginServer: '>=1.5.0' } }];
    expect(
      selectMarketplacePluginIndex({
        sortedIndexes: onlyNewIndexes,
        client: { mode: 'legacy', serverVersion: '1.3.2' }
      })
    ).toBeUndefined();

    expect(
      selectMarketplacePluginIndex({
        sortedIndexes: onlyNewIndexes,
        client: { mode: 'versioned', serverVersion: '1.4.0' }
      })
    ).toEqual({
      index: onlyNewIndexes[0],
      compatible: false,
      isLatestVersion: true,
      latestVersion: '2.0.0'
    });

    expect(
      isMarketplaceIndexCompatible({
        engines: { pluginServer: '>=1.4.0-beta.2' },
        client: { mode: 'versioned', serverVersion: '1.4.0-beta.1' }
      })
    ).toBe(false);
  });
});
