import { describe, expect, it } from 'vitest';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { DatasetConfigAuditItemEnum } from '@fastgpt/global/core/dataset/audit/constants/config';
import { AuditEventEnum, TeamAuditEventList } from '@fastgpt/global/support/user/audit/constants';
import { auditLogMap } from '@fastgpt/web/support/user/audit/constants';
import { formatAuditSummary } from '@fastgpt/web/support/user/audit/presenter';
import {
  buildDatasetConfigAuditChanges,
  stringifyDatasetConfigAuditValue
} from '@fastgpt/service/core/dataset/audit/utils';
import { buildDatasetConfigUpdatePatch } from '@fastgpt/service/core/dataset/audit/patch';
import {
  buildDatasetUpdateAuditLogs,
  resolveDatasetAuditModel
} from '@fastgpt/service/core/dataset/audit/config';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DatasetEntityType } from '@fastgpt/global/core/dataset/type';

describe('dataset level audit events', () => {
  it('keeps every dataset event registered in the team audit event list', () => {
    // 知识库事件与成员事件共用同一个 operationLogs 集合与同一套 OpenAPI 校验；
    // 事件漏登记会表现为「能写入但列表接口读不出」，因此这里做全集对齐断言。
    for (const event of Object.values(DatasetAuditEventEnum)) {
      expect(TeamAuditEventList).toContain(event);
      expect(auditLogMap[event]).toBeDefined();
    }
  });

  it('uses dot-delimited dataset, resource, and action segments', () => {
    for (const event of Object.values(DatasetAuditEventEnum)) {
      // 集合恢复继承的独立事件沿用既有 value；下划线不影响事件注册及历史日志读取。
      if (event === DatasetAuditEventEnum.DATASET_COLLECTION_PERMISSION_INHERITANCE_RESUME)
        continue;
      expect(event).toMatch(/^dataset(?:\.[a-z]+){2,3}$/);
    }
  });

  it('keeps dataset and collection events unique after consolidation', () => {
    const values = Object.values(DatasetAuditEventEnum);
    expect(values).toEqual(
      expect.arrayContaining([
        DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
        DatasetAuditEventEnum.DATASET_TAG_CREATE,
        DatasetAuditEventEnum.DATASET_COLLECTION_CREATE,
        DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
        DatasetAuditEventEnum.DATASET_COLLECTION_MOVE,
        DatasetAuditEventEnum.DATASET_COLLECTION_ENABLE,
        DatasetAuditEventEnum.DATASET_COLLECTION_DISABLE,
        DatasetAuditEventEnum.DATASET_COLLECTION_SOURCE_READ,
        DatasetAuditEventEnum.DATASET_COLLECTION_QA_EXPORT,
        DatasetAuditEventEnum.DATASET_COLLECTION_TAG_ADD,
        DatasetAuditEventEnum.DATASET_COLLECTION_TRAINING_RETRY
      ])
    );
    expect(new Set(values).size).toBe(values.length);
  });

  it('keeps the deprecated dataset update event for historical log rendering', () => {
    expect(TeamAuditEventList).toContain(AuditEventEnum.UPDATE_DATASET);
    expect(auditLogMap[AuditEventEnum.UPDATE_DATASET]).toBeDefined();
  });
});

describe('buildDatasetConfigAuditChanges', () => {
  it('keeps scalar config items as a single readable entry', () => {
    const changes = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.NAME,
      oldValue: 'old-name',
      newValue: 'new-name'
    });

    expect(changes).toEqual([
      {
        changeItem: 'account_team:dataset_config_item_name',
        oldValue: 'old-name',
        newValue: 'new-name'
      }
    ]);
  });

  it('skips config items whose value did not change', () => {
    expect(
      buildDatasetConfigAuditChanges({
        item: DatasetConfigAuditItemEnum.NAME,
        oldValue: 'same',
        newValue: 'same'
      })
    ).toEqual([]);
  });

  it('splits object config into changed leaf fields only', () => {
    const changes = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.CHUNK_SETTINGS,
      oldValue: {
        trainingType: 'chunk',
        chunkSize: 1000,
        indexSize: 512,
        indexPrefixTitle: false
      },
      newValue: {
        trainingType: 'chunk',
        chunkSize: 1000,
        indexSize: 512,
        indexPrefixTitle: true
      }
    });

    // 只有真正变化的字段进日志，未变字段不应稀释可读性
    expect(changes).toEqual([
      {
        changeItem: 'account_team:dataset_config_item_chunkSettings · indexPrefixTitle',
        oldValue: 'common:no',
        newValue: 'common:yes'
      }
    ]);
  });

  it('drops mongoose subdocument ids from the audit output', () => {
    const changes = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.WEBSITE_CONFIG,
      oldValue: {
        _id: { buffer: { 0: 106, 1: 208 } },
        url: 'https://doc.example.com/guide',
        selector: ''
      },
      newValue: {
        _id: { buffer: { 0: 106, 1: 208 } },
        url: 'https://doc.example.com/guide',
        selector: ''
      }
    });

    // 未变化的对象不应产生任何日志，且 `_id` 不能出现在展示文本里
    expect(changes).toEqual([]);
    expect(JSON.stringify(changes)).not.toContain('buffer');
  });

  it('reports nested field paths and removed fields', () => {
    const changes = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.API_DATASET_SERVER,
      oldValue: {
        apiServer: { baseUrl: 'https://old.example.com', basePath: '/v1' },
        yuqueServer: { userId: 'u1' }
      },
      newValue: {
        apiServer: { baseUrl: 'https://new.example.com' }
      }
    });

    expect(changes.map((change) => change.changeItem)).toEqual([
      'account_team:dataset_config_item_apiDatasetServer · apiServer.baseUrl',
      'account_team:dataset_config_item_apiDatasetServer · apiServer.basePath',
      'account_team:dataset_config_item_apiDatasetServer · yuqueServer.userId'
    ]);
    expect(changes[0]).toMatchObject({
      oldValue: 'https://old.example.com',
      newValue: 'https://new.example.com'
    });
    // 被删除的配置项也要体现为「原值 → 空」
    expect(changes[1]).toMatchObject({ oldValue: '/v1', newValue: '-' });
    expect(changes[2]).toMatchObject({ oldValue: 'u1', newValue: '-' });
  });

  it('omits old and new values for credentials nested at any depth', () => {
    const changes = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.API_DATASET_SERVER,
      oldValue: undefined,
      newValue: {
        apiServer: { baseUrl: 'https://api.example.com', authorization: 'Bearer secret-token' }
      }
    });

    const serialized = JSON.stringify(changes);
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('[REDACTED]');
    // 保留字段路径，能看出「凭据被改过」，且不落库新旧值
    expect(changes).toEqual([
      {
        changeItem: 'account_team:dataset_config_item_apiDatasetServer · apiServer.baseUrl',
        oldValue: '-',
        newValue: 'https://api.example.com'
      },
      {
        changeItem: 'account_team:dataset_config_item_apiDatasetServer · apiServer.authorization'
      }
    ]);
  });

  it('records credential rotations without storing old or new values', () => {
    const changes = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.API_DATASET_SERVER,
      oldValue: { apiServer: { authorization: 'Bearer old-secret' } },
      newValue: { apiServer: { authorization: 'Bearer new-secret' } }
    });

    expect(changes).toEqual([
      {
        changeItem: 'account_team:dataset_config_item_apiDatasetServer · apiServer.authorization'
      }
    ]);
    expect(JSON.stringify(changes)).not.toContain('old-secret');
    expect(JSON.stringify(changes)).not.toContain('new-secret');
  });

  it('preserves literal system tokens in free-text fields from generation to formatted summary', () => {
    const dict: Record<string, string> = {
      'account_team:dataset_config_item_intro': '简介',
      'account_team:dataset_config_item_websiteConfig': '网站抓取配置',
      'account_team:dataset_config_field_websiteConfig_selector': '选择器',
      'account_team:dataset_config_item_apiDatasetServer': '第三方来源配置',
      'account_team:dataset_config_field_apiDatasetServer_apiServer_authorization': 'API 认证信息',
      'account_team:dataset_config_item_autoSync': '自动同步',
      'common:yes': '是',
      'common:no': '否'
    };
    const t = (key: string, params?: Record<string, unknown>) => {
      if (key === 'account_team:audit_detail_dataset_config') {
        return `${params?.changeItem}：${params?.oldValue} → ${params?.newValue}`;
      }
      return dict[key] ?? key;
    };

    const [introChange] = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.INTRO,
      oldValue: '[REDACTED]',
      newValue: '已隐藏'
    });
    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
        metadata: introChange,
        t
      })
    ).toBe('简介：[REDACTED] → 已隐藏');

    const [selectorChange] = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.WEBSITE_CONFIG,
      oldValue: { url: 'https://a.example.com', selector: '[REDACTED]' },
      newValue: { url: 'https://a.example.com', selector: '#content' }
    });
    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
        metadata: selectorChange,
        t
      })
    ).toBe('网站抓取配置 · 选择器：[REDACTED] → #content');

    const [secretChange] = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.API_DATASET_SERVER,
      oldValue: { apiServer: { authorization: 'Bearer old' } },
      newValue: { apiServer: { authorization: 'Bearer new' } }
    });
    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
        metadata: secretChange,
        t
      })
    ).toBe('第三方来源配置 · API 认证信息');

    const [autoSyncChange] = buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.AUTO_SYNC,
      oldValue: false,
      newValue: true
    });
    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
        metadata: autoSyncChange,
        t
      })
    ).toBe('自动同步：否 → 是');
  });

  it('does not log unchanged credentials', () => {
    expect(
      buildDatasetConfigAuditChanges({
        item: DatasetConfigAuditItemEnum.API_DATASET_SERVER,
        oldValue: { yuqueServer: { token: 'same-secret' } },
        newValue: { yuqueServer: { token: 'same-secret' } }
      })
    ).toEqual([]);
  });

  it('uses stable model identities for comparison while displaying readable names', () => {
    expect(
      buildDatasetConfigAuditChanges({
        item: DatasetConfigAuditItemEnum.AGENT_MODEL,
        oldValue: 'Shared display name',
        newValue: 'Shared display name',
        compareValues: { oldValue: 'model-id-1', newValue: 'model-id-2' }
      })
    ).toEqual([
      {
        changeItem: 'account_team:dataset_config_item_agentModel',
        oldValue: 'Shared display name',
        newValue: 'Shared display name'
      }
    ]);
  });

  it('renders booleans and arrays without json noise', () => {
    expect(
      buildDatasetConfigAuditChanges({
        item: DatasetConfigAuditItemEnum.AUTO_SYNC,
        oldValue: false,
        newValue: true
      })
    ).toEqual([
      {
        changeItem: 'account_team:dataset_config_item_autoSync',
        oldValue: 'common:no',
        newValue: 'common:yes'
      }
    ]);
  });
});

describe('resolveDatasetAuditModel', () => {
  it('uses the resolved stable ID, display name, and literal source', () => {
    expect(
      resolveDatasetAuditModel({
        reference: { modelId: 'model-id', model: 'old-model-name' },
        modelData: { modelId: 'resolved-id', model: 'provider-model', name: 'Display name' }
      })
    ).toEqual({ modelId: 'resolved-id', modelName: 'Display name', valueSource: 'literal' });
  });

  it('keeps legacy model names as literal when the catalog no longer has the model', () => {
    expect(
      resolveDatasetAuditModel({ reference: { modelId: undefined, model: 'legacy-model' } })
    ).toEqual({ modelId: 'legacy-model', modelName: 'legacy-model', valueSource: 'literal' });
  });

  it('marks unresolved model IDs as fallback instead of exposing raw IDs', () => {
    expect(resolveDatasetAuditModel({ reference: { modelId: 'deleted-model-id' } })).toEqual({
      modelId: 'deleted-model-id',
      modelName: 'common:UnKnow',
      valueSource: 'fallback'
    });
  });

  it('treats an unset model slot as empty (-) instead of common:UnKnow when first configured', () => {
    expect(
      resolveDatasetAuditModel({ reference: { modelId: undefined, model: undefined } })
    ).toEqual({
      modelId: '',
      modelName: undefined,
      valueSource: undefined
    });

    const modelHandle = {
      findModelData: () => undefined
    };

    const changes = buildDatasetUpdateAuditLogs({
      dataset: {} as Parameters<typeof buildDatasetUpdateAuditLogs>[0]['dataset'],
      modelHandle,
      update: {
        clearVlmModel: false,
        audioModelId: 'audio-1',
        audioModelData: { modelId: 'audio-1', model: 'qwen-audio', name: 'Qwen Audio' },
        videoModelId: 'video-1',
        videoModelData: { modelId: 'video-1', model: 'qwen-video', name: 'Qwen Video' },
        apiDatasetServer: { enabled: false },
        chunkSettingsEnabled: false
      }
    });

    expect(changes).toEqual([
      {
        changeItem: 'account_team:dataset_config_item_audioModel',
        oldValue: '-',
        newValue: 'Qwen Audio',
        newValueSource: 'literal'
      },
      {
        changeItem: 'account_team:dataset_config_item_videoModel',
        oldValue: '-',
        newValue: 'Qwen Video',
        newValueSource: 'literal'
      }
    ]);
  });

  it('distinguishes a real model named common:UnKnow from an unresolved fallback end-to-end', () => {
    const dict: Record<string, string> = {
      'account_team:dataset_config_item_agentModel': '知识库 Agent 模型',
      'common:UnKnow': '未知'
    };
    const t = (key: string, params?: Record<string, unknown>) => {
      if (key === 'account_team:audit_detail_dataset_config') {
        return `${params?.changeItem}：${params?.oldValue} → ${params?.newValue}`;
      }
      return dict[key] ?? key;
    };

    const models = new Map([
      ['model-1', { modelId: 'model-1', model: 'provider-1', name: 'common:UnKnow' }],
      ['model-2', { modelId: 'model-2', model: 'provider-2', name: 'GPT-4o' }]
    ]);
    const modelHandle = {
      findModelData: (ref: { modelId?: string }) =>
        ref.modelId ? models.get(ref.modelId) : undefined
    } as Parameters<typeof buildDatasetUpdateAuditLogs>[0]['modelHandle'];

    const [literalChange] = buildDatasetUpdateAuditLogs({
      dataset: { agentModelId: 'model-1' } as Parameters<
        typeof buildDatasetUpdateAuditLogs
      >[0]['dataset'],
      modelHandle,
      update: {
        agentModelId: 'model-2',
        agentModelData: models.get('model-2'),
        clearVlmModel: false,
        apiDatasetServer: { enabled: false },
        chunkSettingsEnabled: false
      }
    });
    expect(literalChange).toEqual({
      changeItem: 'account_team:dataset_config_item_agentModel',
      oldValue: 'common:UnKnow',
      newValue: 'GPT-4o',
      oldValueSource: 'literal',
      newValueSource: 'literal'
    });
    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
        metadata: literalChange,
        t
      })
    ).toBe('知识库 Agent 模型：common:UnKnow → GPT-4o');

    const [fallbackChange] = buildDatasetUpdateAuditLogs({
      dataset: { agentModelId: 'deleted-model-id' } as Parameters<
        typeof buildDatasetUpdateAuditLogs
      >[0]['dataset'],
      modelHandle,
      update: {
        agentModelId: 'model-2',
        agentModelData: models.get('model-2'),
        clearVlmModel: false,
        apiDatasetServer: { enabled: false },
        chunkSettingsEnabled: false
      }
    });
    expect(fallbackChange).toEqual({
      changeItem: 'account_team:dataset_config_item_agentModel',
      oldValue: 'common:UnKnow',
      newValue: 'GPT-4o',
      oldValueSource: 'fallback',
      newValueSource: 'literal'
    });
    expect(
      formatAuditSummary({
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
        metadata: fallbackChange,
        t
      })
    ).toBe('知识库 Agent 模型：未知 → GPT-4o');
  });

  it('audits externalDatasetConfig target changes and credential rotation without leaking secrets or shadowing top-level fields', () => {
    const modelHandle = createModelHandle({
      models: [],
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'v1'
    });
    const secretKeys = new Set(['apiKey', 'customAuthToken']);
    const externalDatasetFixture: DatasetEntityType = {
      _id: '68ad85a7463006c963799a05',
      parentId: null,
      teamId: '68ad85a7463006c963799a00',
      tmbId: '68ad85a7463006c963799a01',
      createTime: new Date('2026-01-01T00:00:00.000Z'),
      updateTime: new Date('2026-01-01T00:00:00.000Z'),
      inheritPermission: true,
      avatar: '',
      name: 'External KB',
      intro: '',
      type: DatasetTypeEnum.externalDataset
    };

    // 即使插件自定义非密文字段与顶层平台字段同名（如 remoteDatasetId / pluginId），
    // 顶层目标变更也不会被遮蔽，且插件非密文字段独立归档于 pluginSettings 下。
    const unchangedMaskedLogs = buildDatasetUpdateAuditLogs({
      dataset: externalDatasetFixture,
      modelHandle,
      update: {
        clearVlmModel: false,
        apiDatasetServer: { enabled: false },
        chunkSettingsEnabled: false,
        externalDatasetConfig: {
          enabled: true,
          secretKeys,
          oldValue: {
            pluginId: 'dify',
            source: 'system',
            remoteDatasetId: 'kb-1',
            secrets: {
              baseUrl: 'https://dify-old.example.com',
              remoteDatasetId: 'plugin-side-same-value',
              apiKey: { secret: 'v1:cipher-old' }
            }
          },
          newValue: {
            pluginId: 'dify',
            source: 'system',
            remoteDatasetId: 'kb-2',
            secrets: {
              baseUrl: 'https://dify-new.example.com',
              remoteDatasetId: 'plugin-side-same-value',
              apiKey: { secret: 'v1:cipher-old' }
            }
          }
        }
      }
    });
    expect(unchangedMaskedLogs).toEqual([
      {
        changeItem: 'account_team:dataset_config_item_externalDatasetConfig · remoteDatasetId',
        oldValue: 'kb-1',
        newValue: 'kb-2'
      },
      {
        changeItem:
          'account_team:dataset_config_item_externalDatasetConfig · pluginSettings.baseUrl',
        oldValue: 'https://dify-old.example.com',
        newValue: 'https://dify-new.example.com'
      }
    ]);

    const rotatedLogs = buildDatasetUpdateAuditLogs({
      dataset: externalDatasetFixture,
      modelHandle,
      update: {
        clearVlmModel: false,
        apiDatasetServer: { enabled: false },
        chunkSettingsEnabled: false,
        externalDatasetConfig: {
          enabled: true,
          secretKeys,
          oldValue: {
            pluginId: 'dify',
            source: 'system',
            remoteDatasetId: 'kb-1',
            secrets: {
              baseUrl: 'https://dify.example.com',
              apiKey: { secret: 'v1:cipher-old' },
              customAuthToken: { secret: 'v1:custom-old' }
            }
          },
          newValue: {
            pluginId: 'dify',
            source: 'system',
            remoteDatasetId: 'kb-1',
            secrets: {
              baseUrl: 'https://dify.example.com',
              apiKey: { secret: 'v1:cipher-new' },
              customAuthToken: { secret: 'v1:custom-old' }
            }
          }
        }
      }
    });
    expect(rotatedLogs).toEqual([
      {
        changeItem: 'account_team:dataset_config_item_externalDatasetConfig · credentials'
      }
    ]);
    expect(JSON.stringify(rotatedLogs)).not.toContain('cipher-old');
    expect(JSON.stringify(rotatedLogs)).not.toContain('cipher-new');
  });
});

describe('buildDatasetConfigUpdatePatch', () => {
  it('retains omitted nested fields and emits only persisted dotted updates', () => {
    const currentValue = {
      apiServer: {
        baseUrl: 'https://api.example.com',
        authorization: 'Bearer secret',
        basePath: '/v1'
      },
      yuqueServer: { userId: 'user-id', token: 'yuque-secret' }
    };
    const { updateFields, effectiveValue } = buildDatasetConfigUpdatePatch({
      currentValue,
      patchValue: { apiServer: { baseUrl: 'https://api.example.com' } },
      rootPath: 'apiDatasetServer'
    });

    expect(updateFields).toEqual({
      'apiDatasetServer.apiServer.baseUrl': 'https://api.example.com'
    });
    expect(effectiveValue).toEqual(currentValue);
    expect(
      buildDatasetConfigAuditChanges({
        item: DatasetConfigAuditItemEnum.API_DATASET_SERVER,
        oldValue: currentValue,
        newValue: effectiveValue
      })
    ).toEqual([]);
  });

  it('preserves omitted fields when a nested credential is rotated', () => {
    const currentValue = {
      apiServer: {
        baseUrl: 'https://api.example.com',
        authorization: 'Bearer old-secret',
        basePath: '/v1'
      }
    };
    const { updateFields, effectiveValue } = buildDatasetConfigUpdatePatch({
      currentValue,
      patchValue: { apiServer: { authorization: 'Bearer new-secret' } },
      rootPath: 'apiDatasetServer'
    });

    expect(updateFields).toEqual({
      'apiDatasetServer.apiServer.authorization': 'Bearer new-secret'
    });
    expect(effectiveValue).toEqual({
      apiServer: {
        baseUrl: 'https://api.example.com',
        authorization: 'Bearer new-secret',
        basePath: '/v1'
      }
    });
  });

  it('treats empty nested objects and nulls as no-ops', () => {
    const currentValue = { apiServer: { baseUrl: 'https://api.example.com' } };
    const { updateFields, effectiveValue } = buildDatasetConfigUpdatePatch({
      currentValue,
      patchValue: { apiServer: {}, yuqueServer: null },
      rootPath: 'apiDatasetServer'
    });

    expect(updateFields).toEqual({});
    expect(effectiveValue).toBe(currentValue);
  });
});

describe('stringifyDatasetConfigAuditValue', () => {
  it('renders empty values as a dash so the log stays readable', () => {
    expect(stringifyDatasetConfigAuditValue({ value: undefined })).toBe('-');
    expect(stringifyDatasetConfigAuditValue({ value: null })).toBe('-');
    expect(stringifyDatasetConfigAuditValue({ value: '' })).toBe('-');
  });

  it('keeps plain strings verbatim instead of quoting them', () => {
    expect(stringifyDatasetConfigAuditValue({ value: 'new name' })).toBe('new name');
  });

  it('never emits mongoose subdocument ids', () => {
    expect(
      stringifyDatasetConfigAuditValue({
        value: { _id: { buffer: { 0: 1 } }, url: 'https://example.com' }
      })
    ).toBe('{"url":"https://example.com"}');
  });
});
