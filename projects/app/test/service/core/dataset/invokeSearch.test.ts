import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  EmbeddingModelDataType,
  LLMModelDataType,
  RerankModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import type { InternalSearchDataResponseItemType } from '@fastgpt/service/common/response/externalQuote';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetSearchParamsSchema } from '@fastgpt/global/core/dataset/search/type';
import { PluginPermissionEnum } from '@fastgpt/global/sdk/fastgpt-plugin';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import { InvokeProcessor, prepareSystemToolInvoke } from '@fastgpt/service/support/invoke/invoke';
import type {
  DatasetSearchDataset,
  DatasetSearchProps,
  DatasetSearchUsage
} from '@fastgpt/service/core/dataset/search/type';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';

const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  findActiveSearchTargetById: vi.fn(),
  findNonFolderIdsByDatasetIds: vi.fn(),
  authDatasetByTmbId: vi.fn(),
  resolveReadableCollectionIds: vi.fn(),
  getTmbInfoByTmbId: vi.fn(),
  getAuthorizedModelIds: vi.fn(),
  assertAuthModels: vi.fn(),
  getTeamModelHandle: vi.fn(),
  assertTeamFrequencyLimit: vi.fn(),
  checkTeamAIPoints: vi.fn(),
  formatModelChars2Points: vi.fn(),
  createUsage: vi.fn(),
  pushChatItemUsage: vi.fn()
}));

vi.mock('@fastgpt/service/core/dataset/search/service', () => ({
  search: mocks.search
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetByTmbId: mocks.authDatasetByTmbId
}));

vi.mock('@fastgpt/service/support/permission/collection/auth', () => ({
  resolveReadableCollectionIds: mocks.resolveReadableCollectionIds
}));

vi.mock('@fastgpt/service/support/user/team/controller', () => ({
  getTmbInfoByTmbId: mocks.getTmbInfoByTmbId
}));

vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  getAuthorizedModelIds: mocks.getAuthorizedModelIds,
  assertAuthModels: mocks.assertAuthModels
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getTeamModelHandle: mocks.getTeamModelHandle
}));

vi.mock('@fastgpt/service/common/api/frequencyLimit', () => ({
  assertTeamFrequencyLimit: mocks.assertTeamFrequencyLimit,
  LimitTypeEnum: { chat: 'chat' }
}));

vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkTeamAIPoints: mocks.checkTeamAIPoints
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: mocks.formatModelChars2Points
}));

vi.mock('@fastgpt/service/support/wallet/usage/submit', () => ({
  submitNewUsage: mocks.createUsage
}));
vi.mock('@fastgpt/service/support/wallet/usage/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/wallet/usage/controller')>()),
  pushChatItemUsage: mocks.pushChatItemUsage
}));

import {
  createInvokeDatasetSearchRuntime,
  searchDatasetForInvoke
} from '@/service/core/dataset/invokeSearch';

const DATASET_SNAPSHOT_ID = '507f1f77bcf86cd799439011';
const DATASET_UNCHECKED_ID = '507f1f77bcf86cd799439012';
const EMBEDDING_SNAPSHOT_MODEL_ID = '68ad85a7463006c963799b01';
const EMBEDDING_MEMBER_MODEL_ID = '68ad85a7463006c963799b02';
const RERANK_MODEL_ID = '68ad85a7463006c963799b03';
const LLM_MODEL_ID = '68ad85a7463006c963799b04';

const embeddingSnapshotModel: EmbeddingModelDataType = {
  type: ModelTypeEnum.embedding,
  modelId: EMBEDDING_SNAPSHOT_MODEL_ID,
  provider: 'OpenAI',
  model: 'text-embedding-snapshot',
  name: 'Snapshot Embedding',
  isActive: true,
  scope: ModelScopeEnum.system,
  config: { defaultToken: 512, maxToken: 8192, weight: 0 }
};

const embeddingMemberModel: EmbeddingModelDataType = {
  type: ModelTypeEnum.embedding,
  modelId: EMBEDDING_MEMBER_MODEL_ID,
  provider: 'OpenAI',
  model: 'text-embedding-member',
  name: 'Member Embedding',
  isActive: true,
  scope: ModelScopeEnum.system,
  config: { defaultToken: 512, maxToken: 8192, weight: 0 }
};

const rerankModel: RerankModelDataType = {
  type: ModelTypeEnum.rerank,
  modelId: RERANK_MODEL_ID,
  provider: 'Cohere',
  model: 'rerank-v3',
  name: 'Rerank V3',
  config: {},
  isActive: true,
  scope: ModelScopeEnum.system
};

const extensionLLMModel: LLMModelDataType = {
  type: ModelTypeEnum.llm,
  modelId: LLM_MODEL_ID,
  provider: 'OpenAI',
  model: 'gpt-4o-mini',
  name: 'GPT-4o mini',
  isActive: true,
  scope: ModelScopeEnum.system,
  config: { maxContext: 128000, maxResponse: 4096, quoteMaxToken: 60000 }
};

const createTestModelHandle = () =>
  createModelHandle({
    models: [embeddingSnapshotModel, embeddingMemberModel, rerankModel, extensionLLMModel],
    configuredDefaultModelIds: {
      embedding: EMBEDDING_SNAPSHOT_MODEL_ID,
      rerank: RERANK_MODEL_ID,
      llm: LLM_MODEL_ID
    },
    revision: 1,
    version: 'v1'
  });

const actor = { teamId: 'team-1', tmbId: 'member-1', isRoot: false };

describe('createInvokeDatasetSearchRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'member-1',
      permission: { hasManagePer: false }
    });
    mocks.getAuthorizedModelIds.mockResolvedValue(new Set([EMBEDDING_MEMBER_MODEL_ID]));
    mocks.assertAuthModels.mockResolvedValue(undefined);
    mocks.getTeamModelHandle.mockResolvedValue(createTestModelHandle());
  });

  it('allows snapshot-authorized datasets to bypass member dataset/collection/embedding ACL while enforcing team isolation', async () => {
    const snapshotDataset: DatasetSearchDataset = {
      _id: DATASET_SNAPSHOT_ID,
      teamId: 'team-1',
      name: 'Published KB',
      type: DatasetTypeEnum.dataset,
      vectorModelId: EMBEDDING_SNAPSHOT_MODEL_ID
    };
    mocks.findActiveSearchTargetById.mockResolvedValue(snapshotDataset);

    const runtime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID],
      modelHandle: createTestModelHandle(),
      datasetRepo: {
        findActiveSearchTargetById: mocks.findActiveSearchTargetById
      },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });

    const loaded = await runtime.permissions.loadReadableDataset({
      actor,
      datasetId: DATASET_SNAPSHOT_ID
    });
    expect(loaded).toEqual(snapshotDataset);
    expect(mocks.findActiveSearchTargetById).toHaveBeenCalledWith({
      datasetId: DATASET_SNAPSHOT_ID,
      teamId: 'team-1'
    });
    expect(mocks.authDatasetByTmbId).not.toHaveBeenCalled();

    const readableCollections = await runtime.permissions.resolveReadableCollectionIds({
      actor,
      datasetIds: [DATASET_SNAPSHOT_ID]
    });
    expect(readableCollections).toBeUndefined();
    expect(mocks.resolveReadableCollectionIds).not.toHaveBeenCalled();

    const models = await runtime.resolveModels({
      actor,
      datasets: [snapshotDataset],
      rerank: { enabled: false },
      queryExtension: { enabled: false }
    });
    expect(models.embeddings).toEqual([embeddingSnapshotModel]);
    expect(mocks.getAuthorizedModelIds).not.toHaveBeenCalled();
    expect(mocks.assertAuthModels).not.toHaveBeenCalled();
  });

  it('throws DatasetErrEnum.unExist when a snapshot-authorized dataset is deleted or belongs to another team', async () => {
    mocks.findActiveSearchTargetById.mockResolvedValue(null);

    const runtime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID],
      datasetRepo: {
        findActiveSearchTargetById: mocks.findActiveSearchTargetById
      },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });

    await expect(
      runtime.permissions.loadReadableDataset({ actor, datasetId: DATASET_SNAPSHOT_ID })
    ).rejects.toBe(DatasetErrEnum.unExist);
  });

  it('enforces member ACL for non-snapshot datasets and unions snapshot collections in mixed searches', async () => {
    const snapshotDataset: DatasetSearchDataset = {
      _id: DATASET_SNAPSHOT_ID,
      teamId: 'team-1',
      name: 'Published KB',
      type: DatasetTypeEnum.dataset,
      vectorModelId: EMBEDDING_SNAPSHOT_MODEL_ID
    };
    const memberDataset: DatasetSearchDataset = {
      _id: DATASET_UNCHECKED_ID,
      teamId: 'team-1',
      name: 'Member KB',
      type: DatasetTypeEnum.dataset,
      vectorModelId: EMBEDDING_MEMBER_MODEL_ID
    };
    mocks.authDatasetByTmbId.mockResolvedValue({ dataset: memberDataset });
    mocks.resolveReadableCollectionIds.mockResolvedValue(['col-member-1']);
    mocks.findNonFolderIdsByDatasetIds.mockResolvedValue(['col-snap-1', 'col-snap-2']);
    mocks.getAuthorizedModelIds.mockResolvedValue(
      new Set([EMBEDDING_MEMBER_MODEL_ID, RERANK_MODEL_ID])
    );

    const runtime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID],
      authorizedModelIds: [LLM_MODEL_ID],
      hasVerifiedMember: true,
      modelHandle: createTestModelHandle(),
      datasetRepo: {
        findActiveSearchTargetById: mocks.findActiveSearchTargetById
      },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });

    const loadedMember = await runtime.permissions.loadReadableDataset({
      actor,
      datasetId: DATASET_UNCHECKED_ID
    });
    expect(loadedMember).toEqual(memberDataset);
    expect(mocks.authDatasetByTmbId).toHaveBeenCalledTimes(1);

    const readableCollections = await runtime.permissions.resolveReadableCollectionIds({
      actor,
      datasetIds: [DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID]
    });
    expect(readableCollections).toEqual(['col-member-1', 'col-snap-1', 'col-snap-2']);
    expect(mocks.resolveReadableCollectionIds).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: [DATASET_UNCHECKED_ID]
      })
    );

    const models = await runtime.resolveModels({
      actor,
      datasets: [snapshotDataset, memberDataset],
      rerank: { enabled: true, weight: 0.5, modelId: RERANK_MODEL_ID },
      queryExtension: { enabled: true, background: '', modelId: LLM_MODEL_ID }
    });
    expect(models.embeddings).toEqual([embeddingSnapshotModel, embeddingMemberModel]);
    expect(models.rerank).toEqual(rerankModel);
    expect(models.queryExtension).toEqual(extensionLLMModel);
    // rerank requires member auth; queryExtension was pre-authorized via authorizedModelIds
    expect(mocks.assertAuthModels).toHaveBeenCalledWith(
      expect.objectContaining({
        modelIds: [RERANK_MODEL_ID],
        action: 'use'
      })
    );
  });

  it('blocks publisher member ACL fallback for anonymous share visitors outside snapshot', async () => {
    const snapshotDataset = {
      _id: DATASET_SNAPSHOT_ID,
      teamId: 'team-1',
      name: 'Published KB',
      type: DatasetTypeEnum.dataset,
      vectorModelId: EMBEDDING_SNAPSHOT_MODEL_ID
    };
    mocks.findActiveSearchTargetById.mockResolvedValue(snapshotDataset);

    const runtime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID],
      authorizedModelIds: [LLM_MODEL_ID],
      isAnonymousVisitor: true,
      modelHandle: createTestModelHandle(),
      datasetRepo: {
        findActiveSearchTargetById: mocks.findActiveSearchTargetById
      },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });

    // Snapshot dataset is allowed without member ACL
    await expect(
      runtime.permissions.loadReadableDataset({ actor, datasetId: DATASET_SNAPSHOT_ID })
    ).resolves.toEqual(snapshotDataset);

    // Non-snapshot dataset is rejected immediately without falling back to publisher's tmbId ACL
    await expect(
      runtime.permissions.loadReadableDataset({ actor, datasetId: DATASET_UNCHECKED_ID })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    expect(mocks.authDatasetByTmbId).not.toHaveBeenCalled();

    // Non-snapshot dataset in collection resolution is also rejected
    await expect(
      runtime.permissions.resolveReadableCollectionIds({
        actor,
        datasetIds: [DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID]
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    expect(mocks.resolveReadableCollectionIds).not.toHaveBeenCalled();

    // Explicit non-snapshot rerank model is rejected
    await expect(
      runtime.resolveModels({
        actor,
        datasets: [snapshotDataset],
        rerank: { enabled: true, weight: 0.5, modelId: RERANK_MODEL_ID },
        queryExtension: { enabled: false }
      })
    ).rejects.toBe('unAuthModel');

    // Default rerank (modelId omitted) is rejected when default model is not in authorizedModelIds
    await expect(
      runtime.resolveModels({
        actor,
        datasets: [snapshotDataset],
        rerank: { enabled: true, weight: 0.5 },
        queryExtension: { enabled: false }
      })
    ).rejects.toBe('unAuthModel');

    // Default queryExtension (modelId omitted) is rejected when default model is not in authorizedModelIds
    const rerankOnlyRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID],
      authorizedModelIds: [RERANK_MODEL_ID],
      isAnonymousVisitor: true,
      modelHandle: createTestModelHandle(),
      datasetRepo: {
        findActiveSearchTargetById: mocks.findActiveSearchTargetById
      },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });
    await expect(
      rerankOnlyRuntime.resolveModels({
        actor,
        datasets: [snapshotDataset],
        rerank: { enabled: true, weight: 0.5 },
        queryExtension: { enabled: true, background: '' }
      })
    ).rejects.toBe('unAuthModel');

    // Default rerank (modelId omitted) + pre-authorized extension model succeeds when both are in authorizedModelIds
    const fullAuthorizedRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID],
      authorizedModelIds: [LLM_MODEL_ID, RERANK_MODEL_ID],
      isAnonymousVisitor: true,
      modelHandle: createTestModelHandle(),
      datasetRepo: {
        findActiveSearchTargetById: mocks.findActiveSearchTargetById
      },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });
    const models = await fullAuthorizedRuntime.resolveModels({
      actor,
      datasets: [snapshotDataset],
      rerank: { enabled: true, weight: 0.5 },
      queryExtension: { enabled: true, background: '', modelId: LLM_MODEL_ID }
    });
    expect(models.embeddings).toEqual([embeddingSnapshotModel]);
    expect(models.rerank).toEqual(rerankModel);
    expect(models.queryExtension).toEqual(extensionLLMModel);
    expect(mocks.getAuthorizedModelIds).not.toHaveBeenCalled();
    expect(mocks.assertAuthModels).not.toHaveBeenCalled();
  });

  it('blocks member ACL fallback and unauthorized default models for legacy sessions lacking hasVerifiedMember', async () => {
    const snapshotDataset = {
      _id: DATASET_SNAPSHOT_ID,
      teamId: 'team-1',
      name: 'Published KB',
      type: DatasetTypeEnum.dataset,
      vectorModelId: EMBEDDING_SNAPSHOT_MODEL_ID
    };
    mocks.findActiveSearchTargetById.mockResolvedValue(snapshotDataset);

    const legacyRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID],
      authorizedModelIds: [LLM_MODEL_ID],
      modelHandle: createTestModelHandle(),
      datasetRepo: {
        findActiveSearchTargetById: mocks.findActiveSearchTargetById
      },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });

    await expect(
      legacyRuntime.permissions.loadReadableDataset({ actor, datasetId: DATASET_SNAPSHOT_ID })
    ).resolves.toEqual(snapshotDataset);

    await expect(
      legacyRuntime.permissions.loadReadableDataset({ actor, datasetId: DATASET_UNCHECKED_ID })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    expect(mocks.authDatasetByTmbId).not.toHaveBeenCalled();

    await expect(
      legacyRuntime.permissions.resolveReadableCollectionIds({
        actor,
        datasetIds: [DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID]
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    expect(mocks.resolveReadableCollectionIds).not.toHaveBeenCalled();

    await expect(
      legacyRuntime.resolveModels({
        actor,
        datasets: [snapshotDataset],
        rerank: { enabled: true, weight: 0.5 },
        queryExtension: { enabled: false }
      })
    ).rejects.toBe('unAuthModel');

    const snapshotModelRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID],
      authorizedModelIds: [LLM_MODEL_ID, RERANK_MODEL_ID],
      modelHandle: createTestModelHandle(),
      datasetRepo: {
        findActiveSearchTargetById: mocks.findActiveSearchTargetById
      },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });
    const models = await snapshotModelRuntime.resolveModels({
      actor,
      datasets: [snapshotDataset],
      rerank: { enabled: true, weight: 0.5 },
      queryExtension: { enabled: true, background: '' }
    });
    expect(models.embeddings).toEqual([embeddingSnapshotModel]);
    expect(models.rerank).toEqual(rerankModel);
    expect(models.queryExtension).toEqual(extensionLLMModel);
    expect(mocks.getAuthorizedModelIds).not.toHaveBeenCalled();
    expect(mocks.assertAuthModels).not.toHaveBeenCalled();
  });

  it('auto-resolves default rerank for multi-embedding invoke search while respecting snapshot boundaries', async () => {
    const snapshotDatasetA: DatasetSearchDataset = {
      _id: DATASET_SNAPSHOT_ID,
      teamId: 'team-1',
      name: 'KB A',
      type: DatasetTypeEnum.dataset,
      vectorModelId: EMBEDDING_SNAPSHOT_MODEL_ID
    };
    const snapshotDatasetB: DatasetSearchDataset = {
      _id: DATASET_UNCHECKED_ID,
      teamId: 'team-1',
      name: 'KB B',
      type: DatasetTypeEnum.dataset,
      vectorModelId: EMBEDDING_MEMBER_MODEL_ID
    };

    // 匿名访客：默认 Rerank 不在 authorizedModelIds 内时禁止回退成员 ACL，直接抛无权错误
    const anonymousNoRerank = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID],
      authorizedModelIds: [],
      isAnonymousVisitor: true,
      modelHandle: createTestModelHandle(),
      datasetRepo: { findActiveSearchTargetById: mocks.findActiveSearchTargetById },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });
    await expect(
      anonymousNoRerank.resolveModels({
        actor,
        datasets: [snapshotDatasetA, snapshotDatasetB],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });

    // 系统未配置默认 Rerank：直接抛配置错误
    const noRerankHandle = createModelHandle({
      models: [embeddingSnapshotModel, embeddingMemberModel, extensionLLMModel],
      configuredDefaultModelIds: {
        embedding: EMBEDDING_SNAPSHOT_MODEL_ID,
        llm: LLM_MODEL_ID
      },
      revision: 1,
      version: 'v1-no-rerank'
    });
    const noRerankRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID],
      hasVerifiedMember: true,
      modelHandle: noRerankHandle,
      datasetRepo: { findActiveSearchTargetById: mocks.findActiveSearchTargetById },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });
    await expect(
      noRerankRuntime.resolveModels({
        actor,
        datasets: [snapshotDatasetA, snapshotDatasetB],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_default_rerank_not_configured'
    });

    // 匿名访客：默认 Rerank 命中 authorizedModelIds 时自动启用
    const anonymousWithRerank = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID],
      authorizedModelIds: [RERANK_MODEL_ID],
      isAnonymousVisitor: true,
      modelHandle: createTestModelHandle(),
      datasetRepo: { findActiveSearchTargetById: mocks.findActiveSearchTargetById },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });
    const autoEnabled = await anonymousWithRerank.resolveModels({
      actor,
      datasets: [snapshotDatasetA, snapshotDatasetB],
      rerank: { enabled: false },
      queryExtension: { enabled: false },
      allowAutoRerank: true
    });
    expect(autoEnabled.rerank).toEqual(rerankModel);

    // 已认证成员：优先命中快照 authorizedModelIds（即使成员无个人 ACL 也不触发成员查库）
    mocks.getTmbInfoByTmbId.mockClear();
    mocks.getAuthorizedModelIds.mockClear();
    const memberSnapshotRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID],
      authorizedModelIds: [RERANK_MODEL_ID],
      hasVerifiedMember: true,
      modelHandle: createTestModelHandle(),
      datasetRepo: { findActiveSearchTargetById: mocks.findActiveSearchTargetById },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });
    const memberSnapshotModels = await memberSnapshotRuntime.resolveModels({
      actor,
      datasets: [snapshotDatasetA, snapshotDatasetB],
      rerank: { enabled: false },
      queryExtension: { enabled: false },
      allowAutoRerank: true
    });
    expect(memberSnapshotModels.rerank).toEqual(rerankModel);
    expect(mocks.getTmbInfoByTmbId).not.toHaveBeenCalled();
    expect(mocks.getAuthorizedModelIds).not.toHaveBeenCalled();

    // 端到端串联（QA2 / P1 #1 回归）：
    // 发布快照包含双库 + R1，工具仅绑定 datasets（无 modelKeys）-> prepareSystemToolInvoke 从团队模型目录按需解析 R1 并签发受限 autoRerankAuthorization
    // -> InvokeProcessor 解码会话 -> 低权限成员检索双库继承 R1，且不会扩大通用 authorizedModelIds 权限。
    const toolSchema = {
      type: 'object' as const,
      properties: {
        datasets: {
          type: 'array' as const,
          format: 'datasetIds',
          items: { type: 'string' as const }
        }
      }
    };
    const publishedSnapshotContext = createWorkflowResourceContext({
      teamId: actor.teamId,
      resources: [
        { type: 'dataset', id: DATASET_SNAPSHOT_ID },
        { type: 'dataset', id: DATASET_UNCHECKED_ID },
        { type: 'model', id: RERANK_MODEL_ID }
      ]
    });
    mocks.getTeamModelHandle.mockResolvedValueOnce(createTestModelHandle());
    const preparedToolInvoke = await prepareSystemToolInvoke({
      appId: 'app-ds-tool-1',
      chatId: 'chat-ds-tool-1',
      uId: 'low-priv-member',
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      hasVerifiedMember: true,
      toolId: 'systemTool-dsTool',
      permissions: [PluginPermissionEnum['dataset:read']],
      resourceContext: publishedSnapshotContext,
      inputSchema: toolSchema,
      rawToolInput: {
        datasets: [{ datasetId: DATASET_SNAPSHOT_ID }, { datasetId: DATASET_UNCHECKED_ID }]
      },
      boundToolInput: {
        datasets: [{ datasetId: DATASET_SNAPSHOT_ID }, { datasetId: DATASET_UNCHECKED_ID }]
      }
    });
    expect(mocks.getTeamModelHandle).toHaveBeenCalledWith({ teamId: actor.teamId });
    const decodedSession = InvokeProcessor.getInstanceFromToken(
      preparedToolInvoke.invokeToken
    ).getDatasetReadSession();
    expect(decodedSession.authorizedModelIds).toBeUndefined();
    expect(decodedSession.authorizedDatasetIds).toEqual([
      DATASET_SNAPSHOT_ID,
      DATASET_UNCHECKED_ID
    ]);
    expect(decodedSession.autoRerankAuthorization).toEqual({
      modelId: RERANK_MODEL_ID,
      datasetGroups: [[DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID]]
    });

    mocks.getTmbInfoByTmbId.mockClear();
    mocks.getAuthorizedModelIds.mockClear();
    const scopedInvokeRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: decodedSession.authorizedDatasetIds,
      authorizedModelIds: decodedSession.authorizedModelIds,
      autoRerankAuthorization: decodedSession.autoRerankAuthorization,
      hasVerifiedMember: decodedSession.hasVerifiedMember,
      isAnonymousVisitor: decodedSession.isAnonymousVisitor,
      modelHandle: createTestModelHandle(),
      datasetRepo: { findActiveSearchTargetById: mocks.findActiveSearchTargetById },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });
    const inheritedAutoRerankModels = await scopedInvokeRuntime.resolveModels({
      actor,
      datasets: [snapshotDatasetA, snapshotDatasetB],
      rerank: { enabled: false },
      queryExtension: { enabled: false },
      allowAutoRerank: true
    });
    expect(inheritedAutoRerankModels.rerank).toEqual(rerankModel);
    expect(mocks.getTmbInfoByTmbId).not.toHaveBeenCalled();
    expect(mocks.getAuthorizedModelIds).not.toHaveBeenCalled();

    // 验证不会扩大通用模型权限：显式请求 rerank.modelId = R1 仍须校验成员 ACL，无权时拒绝
    mocks.getTmbInfoByTmbId.mockResolvedValueOnce({ permission: { isOwner: false } });
    mocks.getAuthorizedModelIds.mockResolvedValueOnce(new Set());
    await expect(
      scopedInvokeRuntime.resolveModels({
        actor,
        datasets: [snapshotDatasetA, snapshotDatasetB],
        rerank: { enabled: true, modelId: RERANK_MODEL_ID, weight: 0.5 },
        queryExtension: { enabled: false },
        allowAutoRerank: false
      })
    ).rejects.toMatchObject({ message: ModelErrEnum.unAuthModel });

    // 同一会话若混入非该静态库组的其他知识库，也不继承 autoRerankAuthorization
    const thirdDataset: DatasetSearchDataset = {
      ...snapshotDatasetB,
      _id: '507f1f77bcf86cd799439099',
      vectorModelId: EMBEDDING_MEMBER_MODEL_ID
    };
    mocks.getTmbInfoByTmbId.mockResolvedValueOnce({ permission: { isOwner: false } });
    mocks.getAuthorizedModelIds.mockResolvedValueOnce(
      new Set([EMBEDDING_SNAPSHOT_MODEL_ID, EMBEDDING_MEMBER_MODEL_ID])
    );
    await expect(
      scopedInvokeRuntime.resolveModels({
        actor,
        datasets: [snapshotDatasetA, thirdDataset],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });

    // 已认证成员：未命中快照时回退成员个人 ACL 解析系统默认 Rerank
    mocks.getAuthorizedModelIds.mockResolvedValueOnce(new Set([RERANK_MODEL_ID]));
    const memberRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID],
      hasVerifiedMember: true,
      modelHandle: createTestModelHandle(),
      datasetRepo: { findActiveSearchTargetById: mocks.findActiveSearchTargetById },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });
    const memberModels = await memberRuntime.resolveModels({
      actor,
      datasets: [snapshotDatasetA, snapshotDatasetB],
      rerank: { enabled: false },
      queryExtension: { enabled: false },
      allowAutoRerank: true
    });
    expect(memberModels.rerank).toEqual(rerankModel);

    // 已认证成员：未命中快照且成员失效（unAuthTeam）时抛出无权错误，基础设施异常仍原样抛出
    mocks.getTmbInfoByTmbId.mockRejectedValueOnce(TeamErrEnum.unAuthTeam);
    await expect(
      memberRuntime.resolveModels({
        actor,
        datasets: [snapshotDatasetA, snapshotDatasetB],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });

    const dbErr = new Error('mongo timeout');
    mocks.getTmbInfoByTmbId.mockRejectedValueOnce(dbErr);
    await expect(
      memberRuntime.resolveModels({
        actor,
        datasets: [snapshotDatasetA, snapshotDatasetB],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toBe(dbErr);
  });

  it('does not fall back to secondary rerank B on invoke member fallback when member lacks global default A', async () => {
    const SECONDARY_RERANK_MODEL_ID = '68ad85a7463006c963799b09';
    const secondaryRerankModel: RerankModelDataType = {
      type: ModelTypeEnum.rerank,
      modelId: SECONDARY_RERANK_MODEL_ID,
      provider: 'Cohere',
      model: 'rerank-secondary-b',
      name: 'Secondary Rerank B',
      config: {},
      isActive: true,
      scope: ModelScopeEnum.system
    };
    const multiRerankHandle = createModelHandle({
      models: [
        embeddingSnapshotModel,
        embeddingMemberModel,
        rerankModel,
        secondaryRerankModel,
        extensionLLMModel
      ],
      configuredDefaultModelIds: {
        embedding: EMBEDDING_SNAPSHOT_MODEL_ID,
        rerank: RERANK_MODEL_ID,
        llm: LLM_MODEL_ID
      },
      revision: 2,
      version: 'v2-multi-rerank'
    });
    const snapshotDatasetA: DatasetSearchDataset = {
      _id: DATASET_SNAPSHOT_ID,
      teamId: 'team-1',
      name: 'KB A',
      type: DatasetTypeEnum.dataset,
      vectorModelId: EMBEDDING_SNAPSHOT_MODEL_ID
    };
    const snapshotDatasetB: DatasetSearchDataset = {
      _id: DATASET_UNCHECKED_ID,
      teamId: 'team-1',
      name: 'KB B',
      type: DatasetTypeEnum.dataset,
      vectorModelId: EMBEDDING_MEMBER_MODEL_ID
    };

    // 成员仅有次选模型 B 权限，无全局系统默认 A 权限 -> 抛出无权错误，绝不选中 B。
    mocks.getAuthorizedModelIds.mockResolvedValueOnce(new Set([SECONDARY_RERANK_MODEL_ID]));
    mocks.assertAuthModels.mockClear();
    const memberRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID, DATASET_UNCHECKED_ID],
      hasVerifiedMember: true,
      modelHandle: multiRerankHandle,
      datasetRepo: { findActiveSearchTargetById: mocks.findActiveSearchTargetById },
      datasetCollectionRepo: {
        findNonFolderIdsByDatasetIds: mocks.findNonFolderIdsByDatasetIds
      }
    });

    await expect(
      memberRuntime.resolveModels({
        actor,
        datasets: [snapshotDatasetA, snapshotDatasetB],
        rerank: { enabled: false },
        queryExtension: { enabled: false },
        allowAutoRerank: true
      })
    ).rejects.toMatchObject({
      name: 'UserError',
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });
    expect(mocks.assertAuthModels).not.toHaveBeenCalled();

    // 成员有全局默认 A 权限 -> 仅校验并返回全局默认 A。
    mocks.getAuthorizedModelIds.mockResolvedValueOnce(
      new Set([RERANK_MODEL_ID, SECONDARY_RERANK_MODEL_ID])
    );
    const allowedModels = await memberRuntime.resolveModels({
      actor,
      datasets: [snapshotDatasetA, snapshotDatasetB],
      rerank: { enabled: false },
      queryExtension: { enabled: false },
      allowAutoRerank: true
    });
    expect(allowedModels.rerank).toEqual(rerankModel);
    expect(mocks.assertAuthModels).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        modelIds: [RERANK_MODEL_ID],
        action: 'use'
      })
    );
  });
});

describe('searchDatasetForInvoke', () => {
  const params = DatasetSearchParamsSchema.parse({
    scope: { datasetIds: [DATASET_SNAPSHOT_ID] },
    query: { text: 'FastGPT' }
  });

  let usage: DatasetSearchUsage;

  beforeEach(() => {
    vi.clearAllMocks();
    usage = {
      items: [
        {
          phase: 'embedding',
          model: embeddingSnapshotModel,
          inputTokens: 100,
          outputTokens: 0,
          usedUserOpenAIKey: false
        },
        {
          phase: 'rerank',
          model: rerankModel,
          inputTokens: 50,
          outputTokens: 0,
          usedUserOpenAIKey: false
        }
      ]
    };
    mocks.formatModelChars2Points.mockImplementation(({ inputTokens, outputTokens }) => ({
      totalPoints: (inputTokens ?? 0) + (outputTokens ?? 0)
    }));
    mocks.search.mockImplementation(async ({ deps }: DatasetSearchProps) => {
      await deps.beforeSearch();
      await deps.onUsage(usage);
      await deps.onSearched?.({
        datasets: [
          { _id: DATASET_SNAPSHOT_ID, name: 'Published KB', type: DatasetTypeEnum.dataset }
        ],
        resultCount: 1,
        durationMs: 12
      });
      return {
        list: [],
        meta: {
          durationMs: 12,
          searchMode: 'embedding',
          maxTokens: 5000,
          similarity: 0,
          usingSimilarityFilter: true,
          usingReRank: true
        }
      };
    });
  });

  it.each([false, true])(
    'attributes tool search usage to a chat or evaluation (evaluation=%s)',
    async (isEvaluation) => {
      const evaluation = {
        usageId: '67f000000000000000000101',
        id: '67f000000000000000000102',
        claimToken: 'lease',
        leaseMs: 60000
      };
      await searchDatasetForInvoke({
        params,
        session: {
          appId: 'app-1',
          chatId: 'chat-1',
          uId: 'user-1',
          teamId: 'team-1',
          tmbId: 'member-1',
          ...(isEvaluation ? { evaluation } : { usageId: 'usage-1' }),
          toolId: 'systemTool-kbHelper',
          permissions: [PluginPermissionEnum['dataset:read']],
          authorizedDatasetIds: [DATASET_SNAPSHOT_ID]
        },
        resolveToolName: async () => 'KB Helper'
      });

      expect(mocks.assertTeamFrequencyLimit).toHaveBeenCalledWith({
        teamId: 'team-1',
        type: 'chat'
      });
      expect(mocks.checkTeamAIPoints).toHaveBeenCalledWith('team-1');
      expect(mocks.pushChatItemUsage).toHaveBeenCalledWith({
        teamId: 'team-1',
        ...(isEvaluation ? { usageId: evaluation.usageId, evaluation } : { usageId: 'usage-1' }),
        nodeUsages: [
          expect.objectContaining({
            moduleName: 'KB Helper',
            modelId: EMBEDDING_SNAPSHOT_MODEL_ID,
            inputTokens: 100,
            totalPoints: 100
          }),
          expect.objectContaining({
            moduleName: 'KB Helper',
            modelId: RERANK_MODEL_ID,
            inputTokens: 50,
            totalPoints: 50
          })
        ]
      });
      expect(mocks.createUsage).not.toHaveBeenCalled();
      expect(vi.mocked(pushTrack.datasetSearch)).toHaveBeenCalledWith({
        teamId: 'team-1',
        datasetIds: [DATASET_SNAPSHOT_ID]
      });
    }
  );

  it('creates standalone plugin usage when usageId is absent for non-debug tools', async () => {
    await searchDatasetForInvoke({
      params,
      session: {
        appId: '67f000000000000000000004',
        chatId: 'chat-1',
        uId: 'user-1',
        teamId: 'team-1',
        tmbId: 'member-1',
        toolId: 'systemTool-kbHelper',
        permissions: [PluginPermissionEnum['dataset:read']]
      },
      resolveToolName: async () => 'KB Helper'
    });

    expect(mocks.pushChatItemUsage).not.toHaveBeenCalled();
    expect(mocks.createUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'team-1',
        tmbId: 'member-1',
        appName: 'KB Helper',
        source: UsageSourceEnum.plugin,
        usageCategory: 'appRun',
        usageScene: 'appUsage',
        sourceChannel: 'plugin',
        appId: '67f000000000000000000004',
        relatedObjectType: 'app',
        relatedObjectId: '67f000000000000000000004',
        totalPoints: 150
      })
    );
  });

  it('skips standalone usage creation for debug tool sessions without usageId', async () => {
    await searchDatasetForInvoke({
      params,
      session: {
        appId: 'app-1',
        chatId: 'chat-1',
        uId: 'user-1',
        teamId: 'team-1',
        tmbId: 'member-1',
        toolId: 'debug:tmbId:member-1',
        permissions: [PluginPermissionEnum['dataset:read']]
      },
      resolveToolName: async () => 'Debug Tool'
    });

    expect(mocks.pushChatItemUsage).not.toHaveBeenCalled();
    expect(mocks.createUsage).not.toHaveBeenCalled();
  });

  it('normalizes uppercase hex dataset IDs when matching snapshot authorization', async () => {
    const lowerId = '507f1f77bcf86cd799439011';
    const upperId = lowerId.toUpperCase();
    const datasetRepo = {
      findActiveSearchTargetById: vi.fn().mockResolvedValue({
        _id: upperId,
        teamId: 'team-1',
        vectorModel: 'text-embedding-3-small',
        vectorModelId: 'emb-1'
      })
    };
    const runtime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [lowerId],
      datasetRepo
    });

    const loaded = await runtime.permissions.loadReadableDataset({
      actor: { teamId: 'team-1', tmbId: 'member-1', isRoot: false },
      datasetId: upperId
    });
    expect(loaded._id).toBe(upperId);
    expect(datasetRepo.findActiveSearchTargetById).toHaveBeenCalledWith({
      datasetId: upperId,
      teamId: 'team-1'
    });
    expect(mocks.authDatasetByTmbId).not.toHaveBeenCalled();

    const readableCollections = await runtime.permissions.resolveReadableCollectionIds({
      actor: { teamId: 'team-1', tmbId: 'member-1', isRoot: false },
      datasetIds: [upperId]
    });
    expect(readableCollections).toBeUndefined();
  });

  it('skips embedding model resolution for externalDataset with queryExtension and triggers auto-rerank on mixed sources', async () => {
    const extId = '507f1f77bcf86cd799439099';
    // 仅包含扩展 LLM、不含任何 embedding 模型：若误对外部知识库解析向量模型会直接抛出 modelUnConfigured。
    const handle = createModelHandle({
      models: [extensionLLMModel],
      configuredDefaultModelIds: { llm: LLM_MODEL_ID },
      revision: 1,
      version: 'v1'
    });
    const runtime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [extId],
      authorizedModelIds: [LLM_MODEL_ID],
      modelHandle: handle
    });

    const models = await runtime.resolveModels({
      actor,
      datasets: [
        {
          _id: extId,
          teamId: 'team-1',
          name: 'External KB',
          type: DatasetTypeEnum.externalDataset
        }
      ],
      rerank: { enabled: false },
      queryExtension: { enabled: true, modelId: LLM_MODEL_ID, background: '' }
    });

    expect(models.embeddings).toEqual([]);
    expect(models.queryExtension?.modelId).toBe(LLM_MODEL_ID);
    expect(models.rerank).toBeUndefined();

    // 原生 + 外部混选时自动触发默认重排解析（无需显式开启 rerank），同时仅解析原生库的向量模型
    const mixedHandle = createModelHandle({
      models: [embeddingSnapshotModel, rerankModel, extensionLLMModel],
      configuredDefaultModelIds: { rerank: RERANK_MODEL_ID },
      revision: 1,
      version: 'v1'
    });
    const mixedRuntime = createInvokeDatasetSearchRuntime({
      authorizedDatasetIds: [DATASET_SNAPSHOT_ID, extId],
      authorizedModelIds: [EMBEDDING_SNAPSHOT_MODEL_ID],
      autoRerankAuthorization: {
        modelId: RERANK_MODEL_ID,
        datasetGroups: [[DATASET_SNAPSHOT_ID, extId]]
      },
      hasVerifiedMember: false,
      modelHandle: mixedHandle
    });

    const mixedModels = await mixedRuntime.resolveModels({
      actor,
      datasets: [
        {
          _id: DATASET_SNAPSHOT_ID,
          teamId: 'team-1',
          name: 'Native KB',
          type: DatasetTypeEnum.dataset,
          vectorModelId: EMBEDDING_SNAPSHOT_MODEL_ID
        },
        {
          _id: extId,
          teamId: 'team-1',
          name: 'External KB',
          type: DatasetTypeEnum.externalDataset
        }
      ],
      rerank: { enabled: false },
      allowAutoRerank: true,
      queryExtension: { enabled: false }
    });

    expect(mixedModels.embeddings.map((m) => m.modelId)).toEqual([EMBEDDING_SNAPSHOT_MODEL_ID]);
    expect(mixedModels.rerank?.modelId).toBe(RERANK_MODEL_ID);
  });

  it('runs real search orchestration through searchDatasetForInvoke and strips externalTargetFingerprint from DatasetSearchResultSchema (#13/#16)', async () => {
    const extId = '507f1f77bcf86cd799439099';
    const { search: actualSearch } = await vi.importActual<
      typeof import('@fastgpt/service/core/dataset/search/service')
    >('@fastgpt/service/core/dataset/search/service');
    const { DatasetSearchResultSchema } = await vi.importActual<
      typeof import('@fastgpt/global/core/dataset/search/type')
    >('@fastgpt/global/core/dataset/search/type');

    mocks.formatModelChars2Points.mockReturnValue({
      totalPoints: 6,
      modelName: 'Snapshot Embedding'
    });
    mocks.search.mockImplementationOnce(async (props) =>
      actualSearch({
        ...props,
        deps: {
          ...props.deps,
          permissions: {
            loadReadableDataset: async ({ datasetId }) => ({
              _id: datasetId,
              teamId: 'team-1',
              name: 'External KB',
              type: DatasetTypeEnum.externalDataset
            }),
            resolveReadableCollectionIds: async () => undefined
          },
          resolveModels: async () => ({
            embeddings: [],
            rerank: undefined
          }),
          recall: async () => {
            const internalHit: InternalSearchDataResponseItemType = {
              id: 'ext-invoke-1',
              q: 'External invoke hit',
              a: '',
              datasetId: extId,
              collectionId: `external:${extId}:doc-1`,
              sourceName: 'Remote.md',
              chunkIndex: 0,
              score: [],
              updateTime: new Date(),
              externalTargetFingerprint: 'v1:must-not-leak',
              externalSource: {}
            };
            return {
              searchRes: [internalHit],
              embeddingTokens: 0,
              reRankInputTokens: 0,
              searchMode: 'embedding',
              limit: 5000,
              similarity: 0,
              usingReRank: false,
              usingSimilarityFilter: false
            };
          }
        }
      })
    );

    const res = await searchDatasetForInvoke({
      params: DatasetSearchParamsSchema.parse({
        scope: {
          datasetIds: [extId]
        },
        query: {
          text: 'invoke external search'
        }
      }),
      session: {
        appId: 'app-1',
        chatId: 'chat-1',
        uId: 'user-1',
        teamId: 'team-1',
        tmbId: 'member-1',
        toolId: 'systemTool-kbHelper',
        permissions: [PluginPermissionEnum['dataset:read']],
        authorizedDatasetIds: [extId],
        authorizedModelIds: []
      },
      resolveToolName: async () => 'Hybrid Tool'
    });

    expect(res.list).toHaveLength(1);
    expect(res.list[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(DatasetSearchResultSchema.parse(res).list[0]).not.toHaveProperty(
      'externalTargetFingerprint'
    );
  });
});
