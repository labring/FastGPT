import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type {
  SystemPluginToolDTO,
  SystemPluginToolRepository
} from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import { SystemToolSecretMaskedValue } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { decryptSecret, encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  disableSystemPlugin: vi.fn(),
  restoreSystemPlugin: vi.fn(),
  findByPluginId: vi.fn<SystemPluginToolRepository['findByPluginId']>(),
  upsertByPluginId: vi.fn<SystemPluginToolRepository['upsertByPluginId']>(),
  updateChildrenByParentPrefix: vi.fn<SystemPluginToolRepository['updateChildrenByParentPrefix']>(),
  getSystemToolDetail: vi.fn()
}));

const { systemToolOverrides } = vi.hoisted(
  (): {
    systemToolOverrides: Partial<
      Pick<
        SystemPluginToolRepository,
        'findByPluginId' | 'upsertByPluginId' | 'updateChildrenByParentPrefix'
      >
    >;
  } => ({ systemToolOverrides: {} })
);

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SystemPluginToolRepository',
    overrides: systemToolOverrides
  });
});

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: () => ({
      getSystemToolDetail: mocks.getSystemToolDetail
    })
  }
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/lifecycle', () => ({
  disableSystemPlugin: mocks.disableSystemPlugin,
  restoreSystemPlugin: mocks.restoreSystemPlugin
}));

import { handler, type updateToolBody } from '@/pages/api/core/plugin/admin/tool/update';

const createToolDto = (
  overrides: Partial<SystemPluginToolDTO> & Pick<SystemPluginToolDTO, 'pluginId'>
): SystemPluginToolDTO => ({
  _id: createEntityId(),
  status: PluginStatusEnum.Normal,
  originCost: 0,
  currentCost: 0,
  hasTokenFee: false,
  systemKeyCost: 0,
  ...overrides
});

const createRequest = (body: updateToolBody) =>
  ({ body, query: {} }) as ApiRequestProps<updateToolBody, Record<string, never>>;

const emptyRes = {} as ApiResponseType<unknown>;

const extractEncryptedSecret = (value: unknown): string => {
  if (
    typeof value === 'object' &&
    value !== null &&
    'apiKey' in value &&
    typeof value.apiKey === 'object' &&
    value.apiKey !== null &&
    'secret' in value.apiKey &&
    typeof value.apiKey.secret === 'string'
  ) {
    return value.apiKey.secret;
  }
  throw new Error('Expected encrypted apiKey secret');
};

describe('admin system tool update handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue(undefined);
    mocks.findByPluginId.mockResolvedValue(null);
    mocks.upsertByPluginId.mockResolvedValue(undefined);
    mocks.updateChildrenByParentPrefix.mockResolvedValue(0);
    mocks.getSystemToolDetail.mockResolvedValue({
      secretSchema: {
        type: 'object',
        properties: {
          apiKey: { type: 'string', isSecret: true }
        }
      }
    });
    systemToolOverrides.findByPluginId = mocks.findByPluginId;
    systemToolOverrides.upsertByPluginId = mocks.upsertByPluginId;
    systemToolOverrides.updateChildrenByParentPrefix = mocks.updateChildrenByParentPrefix;
  });

  afterEach(() => {
    resetDalRepoOverrides(systemToolOverrides);
  });

  it('同步父工具密钥到所有已有子工具，即使请求没有携带 children', async () => {
    await handler(
      createRequest({
        id: 'systemTool-weather',
        secretsVal: null
      }),
      emptyRes
    );

    expect(mocks.updateChildrenByParentPrefix).toHaveBeenCalledWith({
      parentPluginId: 'systemTool-weather',
      data: { secretsVal: null },
      tx: expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
    });
    expect(mocks.upsertByPluginId).toHaveBeenCalledTimes(1);
    expect(mocks.upsertByPluginId).toHaveBeenCalledWith({
      pluginId: 'systemTool-weather',
      data: { secretsVal: null },
      tx: expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
    });
  });

  it('仅更新父工具状态时同步已有子工具状态', async () => {
    await handler(
      createRequest({
        id: 'systemTool-weather',
        status: PluginStatusEnum.Offline
      }),
      emptyRes
    );

    expect(mocks.updateChildrenByParentPrefix).toHaveBeenCalledWith({
      parentPluginId: 'systemTool-weather',
      data: { status: PluginStatusEnum.Offline },
      tx: expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
    });
  });

  it('does not commit local uninstall when the plugin server fails', async () => {
    mocks.disableSystemPlugin.mockRejectedValueOnce(new Error('remote failed'));
    await expect(
      handler(
        createRequest({ id: 'systemTool-weather', status: PluginStatusEnum.Offline }),
        emptyRes
      )
    ).rejects.toThrow('remote failed');
    expect(mocks.upsertByPluginId).not.toHaveBeenCalled();
    expect(mocks.updateChildrenByParentPrefix).not.toHaveBeenCalled();
  });

  it('activates retained remote files before restoring local configuration', async () => {
    mocks.findByPluginId.mockResolvedValueOnce(
      createToolDto({
        pluginId: 'systemTool-weather',
        status: PluginStatusEnum.Offline
      })
    );
    await handler(
      createRequest({ id: 'systemTool-weather', status: PluginStatusEnum.Normal }),
      emptyRes
    );
    expect(mocks.restoreSystemPlugin).toHaveBeenCalledWith('weather');
    expect(mocks.restoreSystemPlugin.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.upsertByPluginId.mock.invocationCallOrder[0]
    );
  });

  it('does not invoke remote lifecycle when updating status of a child tool', async () => {
    await handler(
      createRequest({ id: 'systemTool-weather/forecast', status: PluginStatusEnum.Offline }),
      emptyRes
    );
    expect(mocks.disableSystemPlugin).not.toHaveBeenCalled();
    expect(mocks.restoreSystemPlugin).not.toHaveBeenCalled();
    expect(mocks.upsertByPluginId).toHaveBeenCalledWith({
      pluginId: 'systemTool-weather/forecast',
      data: expect.objectContaining({ status: PluginStatusEnum.Offline }),
      tx: expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
    });
  });

  it('仅提交 tags 时局部更新 customConfig.tags，不重写其余配置字段', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createToolDto({
        pluginId: 'systemTool-weather',
        customConfig: {
          name: 'Weather',
          intro: 'Weather intro',
          version: '1.0.0'
        }
      })
    );

    await handler(
      createRequest({
        id: 'systemTool-weather',
        tags: ['weather']
      }),
      emptyRes
    );

    expect(mocks.upsertByPluginId.mock.calls[0]?.[0].data).toEqual({
      customConfig: {
        tags: ['weather']
      }
    });
  });

  it('仅更新价格且未提交 tags 时完全省略 customConfig 写入以保留历史配置键', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createToolDto({
        pluginId: 'systemTool-weather',
        customConfig: {
          tags: ['weather']
        }
      })
    );

    await handler(
      createRequest({
        id: 'systemTool-weather',
        currentCost: 5
      }),
      emptyRes
    );

    const payload = mocks.upsertByPluginId.mock.calls[0]?.[0].data;
    expect(payload).toEqual({ currentCost: 5 });
    expect(payload).not.toHaveProperty('customConfig');
  });

  it('显式提交空 tags 数组时局部清空 customConfig.tags', async () => {
    await handler(
      createRequest({
        id: 'systemTool-weather',
        tags: []
      }),
      emptyRes
    );

    expect(mocks.upsertByPluginId.mock.calls[0]?.[0].data).toEqual({
      customConfig: {
        tags: []
      }
    });
  });

  it('为新建的子工具写入与父工具一致的密钥', async () => {
    const secretsVal = { apiKey: 'plain-value' };

    await handler(
      createRequest({
        id: 'systemTool-weather',
        secretsVal,
        children: [{ id: 'forecast', systemKeyCost: 2 }]
      }),
      emptyRes
    );

    const storedSecretsVal = mocks.upsertByPluginId.mock.calls[0]?.[0].data.secretsVal;
    expect(decryptSecret(extractEncryptedSecret(storedSecretsVal))).toBe('plain-value');

    expect(mocks.updateChildrenByParentPrefix).toHaveBeenCalledWith({
      parentPluginId: 'systemTool-weather',
      data: { secretsVal: storedSecretsVal },
      tx: expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
    });
    expect(mocks.upsertByPluginId).toHaveBeenLastCalledWith({
      pluginId: 'systemTool-weather/forecast',
      data: expect.objectContaining({
        systemKeyCost: 2,
        secretsVal: storedSecretsVal
      }),
      tx: expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
    });
  });

  it('保留管理员详情返回的 masked 系统密钥', async () => {
    mocks.findByPluginId.mockResolvedValue(
      createToolDto({
        pluginId: 'systemTool-weather',
        secretsVal: { apiKey: { secret: encryptSecret('configured-value') } },
        customConfig: {}
      })
    );

    await handler(
      createRequest({
        id: 'systemTool-weather',
        secretsVal: { apiKey: SystemToolSecretMaskedValue }
      }),
      emptyRes
    );

    const storedSecretsVal = mocks.upsertByPluginId.mock.calls[0]?.[0].data.secretsVal;
    expect(decryptSecret(extractEncryptedSecret(storedSecretsVal))).toBe('configured-value');
  });

  it('rejects Offline -> Normal restore when tool is incompatible without calling restoreSystemPlugin or upsertByPluginId', async () => {
    mocks.findByPluginId.mockResolvedValueOnce(
      createToolDto({
        pluginId: 'systemTool-weather',
        status: PluginStatusEnum.Offline
      })
    );
    mocks.getSystemToolDetail.mockResolvedValueOnce({
      compatible: false,
      engines: { pluginServer: '>=1.4.0' }
    });

    await expect(
      handler(
        createRequest({ id: 'systemTool-weather', status: PluginStatusEnum.Normal }),
        emptyRes
      )
    ).rejects.toBe(PluginErrEnum.incompatibleVersion);

    expect(mocks.getSystemToolDetail).toHaveBeenCalledWith({
      pluginId: 'systemTool-weather',
      source: 'system',
      includeDisabled: true
    });
    expect(mocks.restoreSystemPlugin).not.toHaveBeenCalled();
    expect(mocks.upsertByPluginId).not.toHaveBeenCalled();
  });

  it.each([PluginStatusEnum.Hidden, PluginStatusEnum.SoonOffline])(
    'rejects %s -> Normal activation when tool is incompatible without writing to DB',
    async (currentStatus) => {
      mocks.findByPluginId.mockResolvedValueOnce(
        createToolDto({
          pluginId: 'systemTool-weather',
          status: currentStatus
        })
      );
      mocks.getSystemToolDetail.mockResolvedValueOnce({
        compatible: false,
        engines: { pluginServer: '>=1.4.0' }
      });

      await expect(
        handler(
          createRequest({ id: 'systemTool-weather', status: PluginStatusEnum.Normal }),
          emptyRes
        )
      ).rejects.toBe(PluginErrEnum.incompatibleVersion);

      expect(mocks.getSystemToolDetail).toHaveBeenCalledWith({
        pluginId: 'systemTool-weather',
        source: 'system'
      });
      expect(mocks.restoreSystemPlugin).not.toHaveBeenCalled();
      expect(mocks.upsertByPluginId).not.toHaveBeenCalled();
    }
  );

  it('allows saving metadata with status Normal for an unpersisted incompatible tool', async () => {
    mocks.findByPluginId.mockResolvedValueOnce(null);
    mocks.getSystemToolDetail.mockResolvedValueOnce({
      compatible: false,
      engines: { pluginServer: '>=1.4.0' }
    });

    await handler(
      createRequest({
        id: 'systemTool-weather',
        status: PluginStatusEnum.Normal,
        tags: ['weather']
      }),
      emptyRes
    );

    expect(mocks.restoreSystemPlugin).not.toHaveBeenCalled();
    expect(mocks.upsertByPluginId).toHaveBeenCalledWith({
      pluginId: 'systemTool-weather',
      data: {
        status: PluginStatusEnum.Normal,
        customConfig: { tags: ['weather'] }
      },
      tx: expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
    });
  });

  it.each([PluginStatusEnum.Hidden, PluginStatusEnum.SoonOffline])(
    'allows transitioning an incompatible tool from Normal to %s',
    async (targetStatus) => {
      mocks.findByPluginId.mockResolvedValueOnce(
        createToolDto({
          pluginId: 'systemTool-weather',
          status: PluginStatusEnum.Normal
        })
      );
      mocks.getSystemToolDetail.mockResolvedValueOnce({
        compatible: false,
        engines: { pluginServer: '>=1.4.0' }
      });

      await handler(
        createRequest({
          id: 'systemTool-weather',
          status: targetStatus
        }),
        emptyRes
      );

      expect(mocks.restoreSystemPlugin).not.toHaveBeenCalled();
      expect(mocks.upsertByPluginId).toHaveBeenCalledWith({
        pluginId: 'systemTool-weather',
        data: { status: targetStatus },
        tx: expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
      });
    }
  );
});
