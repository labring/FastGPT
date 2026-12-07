import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type {
  SystemPluginToolDTO,
  SystemPluginToolRepository
} from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  validateSystemToolWorkflowAssociation: vi.fn(),
  findByPluginId: vi.fn<SystemPluginToolRepository['findByPluginId']>(),
  findMinPluginOrder: vi.fn<SystemPluginToolRepository['findMinPluginOrder']>(),
  createSystemTool: vi.fn<SystemPluginToolRepository['create']>(),
  updateByPluginId: vi.fn<SystemPluginToolRepository['updateByPluginId']>()
}));

const { systemToolOverrides } = vi.hoisted(
  (): {
    systemToolOverrides: Partial<
      Pick<
        SystemPluginToolRepository,
        'findByPluginId' | 'findMinPluginOrder' | 'create' | 'updateByPluginId'
      >
    >;
  } => ({ systemToolOverrides: {} })
);

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/service/core/app/tool/workflowTool/service', () => ({
  validateSystemToolWorkflowAssociation: mocks.validateSystemToolWorkflowAssociation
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

import {
  handler as createHandler,
  type createPluginBody
} from '@/pages/api/core/plugin/admin/tool/app/create';
import {
  handler as updateHandler,
  type updateWorkflowToolBody
} from '@/pages/api/core/plugin/admin/tool/app/update';

const createBody: createPluginBody = {
  name: 'Workflow tool',
  avatar: 'workflow.svg',
  intro: 'Workflow tool intro',
  associatedPluginId: 'workflow-app'
};

const updatePlugin: SystemPluginToolDTO = {
  _id: createEntityId(),
  pluginId: 'commercial-tool',
  status: PluginStatusEnum.Normal,
  originCost: 0,
  currentCost: 0,
  hasTokenFee: false,
  systemKeyCost: 0,
  customConfig: {
    name: 'Workflow tool',
    avatar: 'workflow.svg',
    intro: 'Workflow tool intro',
    version: 'version-1',
    tags: [],
    associatedPluginId: 'workflow-app',
    userGuide: undefined,
    author: 'FastGPT'
  }
};

const createRequest = <TBody>(body: TBody) =>
  ({ body, query: {} }) as ApiRequestProps<TBody, Record<string, never>>;

const emptyRes = {} as ApiResponseType<unknown>;

describe('system tool workflow association validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue(undefined);
    mocks.validateSystemToolWorkflowAssociation.mockResolvedValue(undefined);
    mocks.findByPluginId.mockResolvedValue(null);
    mocks.findMinPluginOrder.mockResolvedValue(null);
    mocks.createSystemTool.mockResolvedValue(updatePlugin);
    mocks.updateByPluginId.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    systemToolOverrides.findByPluginId = mocks.findByPluginId;
    systemToolOverrides.findMinPluginOrder = mocks.findMinPluginOrder;
    systemToolOverrides.create = mocks.createSystemTool;
    systemToolOverrides.updateByPluginId = mocks.updateByPluginId;
  });

  afterEach(() => {
    resetDalRepoOverrides(systemToolOverrides);
  });

  it('validates the associated workflow before creating a system tool', async () => {
    const error = new Error('unsupported workflow input');
    mocks.validateSystemToolWorkflowAssociation.mockRejectedValueOnce(error);

    await expect(createHandler(createRequest(createBody), emptyRes)).rejects.toThrow(error);

    expect(mocks.validateSystemToolWorkflowAssociation).toHaveBeenCalledWith('workflow-app');
    expect(mocks.findMinPluginOrder).not.toHaveBeenCalled();
    expect(mocks.createSystemTool).not.toHaveBeenCalled();
  });

  it('does not revalidate an unchanged association during update', async () => {
    mocks.findByPluginId.mockResolvedValueOnce(updatePlugin);

    await expect(
      updateHandler(
        createRequest<updateWorkflowToolBody>({
          id: 'commercial-tool',
          status: PluginStatusEnum.Normal
        }),
        emptyRes
      )
    ).resolves.toEqual({});

    expect(mocks.validateSystemToolWorkflowAssociation).not.toHaveBeenCalled();
    expect(mocks.updateByPluginId).toHaveBeenCalledTimes(1);
    expect(mocks.updateByPluginId.mock.calls[0]?.[0].data).toEqual({
      status: PluginStatusEnum.Normal
    });
  });

  it('validates a new association during update', async () => {
    mocks.findByPluginId.mockResolvedValueOnce(updatePlugin);
    const error = new Error('unsupported workflow input');
    mocks.validateSystemToolWorkflowAssociation.mockRejectedValueOnce(error);

    await expect(
      updateHandler(
        createRequest<updateWorkflowToolBody>({
          id: 'commercial-tool',
          associatedPluginId: 'new-workflow-app'
        }),
        emptyRes
      )
    ).rejects.toThrow(error);

    expect(mocks.validateSystemToolWorkflowAssociation).toHaveBeenCalledWith('new-workflow-app');
    expect(mocks.updateByPluginId).not.toHaveBeenCalled();
  });

  it('persists secretsVal fields for workflow tools', async () => {
    await expect(
      createHandler(
        createRequest<createPluginBody>({
          ...createBody,
          secretsVal: { apiKey: 'plain-value' }
        }),
        emptyRes
      )
    ).resolves.toEqual({});

    expect(mocks.createSystemTool.mock.calls[0]?.[0].data).toHaveProperty('secretsVal', {
      apiKey: 'plain-value'
    });

    mocks.findByPluginId.mockResolvedValueOnce(updatePlugin);
    await expect(
      updateHandler(
        createRequest<updateWorkflowToolBody>({
          id: 'commercial-tool',
          secretsVal: { apiKey: 'plain-value' }
        }),
        emptyRes
      )
    ).resolves.toEqual({});

    expect(mocks.updateByPluginId.mock.calls[0]?.[0].data).toHaveProperty('secretsVal', {
      apiKey: 'plain-value'
    });
  });
});
