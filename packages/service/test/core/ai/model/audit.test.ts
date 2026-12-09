import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdminAuditEventEnum,
  AuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import { AuditResourceTypeEnum } from '@fastgpt/global/support/user/audit/type';

const auditMocks = vi.hoisted(() => ({
  addAuditLog: vi.fn().mockResolvedValue(undefined),
  resolvePersistentAdminAuditTmbId: vi.fn().mockResolvedValue('68ad85a7463006c963799f01'),
  getModelProvider: vi.fn().mockReturnValue({ avatar: 'model/openai' })
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: auditMocks.addAuditLog,
  resolvePersistentAdminAuditTmbId: auditMocks.resolvePersistentAdminAuditTmbId
}));

vi.mock('@fastgpt/service/core/ai/model/provider/controller', () => ({
  getModelProvider: auditMocks.getModelProvider
}));

import {
  diffChannelUpdateAudit,
  diffModelUpdateAudit,
  recordChannelUpdateAudit,
  recordDefaultModelUpdateAudit,
  recordImportModelsJsonAudit,
  recordModelCollaboratorAudit,
  recordModelCreateAudit,
  recordModelOrderAudit,
  recordModelStatusConfigAudit
} from '@fastgpt/service/core/ai/model/audit';

describe('model and channel audit helper', () => {
  const actor = {
    userId: '68ad85a7463006c963799001',
    teamId: '68ad85a7463006c963799002',
    tmbId: '68ad85a7463006c963799003'
  };

  beforeEach(() => {
    vi.clearAllMocks();
    auditMocks.resolvePersistentAdminAuditTmbId.mockResolvedValue('68ad85a7463006c963799f01');
  });

  it('diffs model updates without leaking secrets or emitting no-op entries', () => {
    const existing = {
      model: 'gpt-4',
      name: 'GPT-4',
      provider: 'OpenAI',
      isActive: true,
      isUpcomingDeprecation: false,
      testMode: false,
      pricing: { inputPrice: 1 },
      config: { maxContext: 8000, defaultSystemChatPrompt: 'secret-old' },
      requestUrl: 'https://old.example.com/v1',
      requestAuth: 'sk-old-secret'
    };

    expect(diffModelUpdateAudit({ existing, next: { ...existing } })).toBeUndefined();

    const diff = diffModelUpdateAudit({
      existing,
      next: {
        ...existing,
        model: 'gpt-4o',
        name: 'GPT-4o',
        config: { maxContext: 16000, defaultSystemChatPrompt: 'secret-new' },
        requestUrl: 'https://new.example.com/v1?token=secret',
        requestAuth: 'sk-new-secret'
      }
    });

    expect(diff).toEqual({
      oldModel: 'gpt-4',
      newModel: 'gpt-4o',
      oldName: 'GPT-4',
      newName: 'GPT-4o',
      changedFields: ['config', 'requestUrl', 'requestAuth']
    });
    expect(JSON.stringify(diff)).not.toContain('sk-new-secret');
    expect(JSON.stringify(diff)).not.toContain('secret-new');
    expect(JSON.stringify(diff)).not.toContain('new.example.com');

    // 省略 isActive / isUpcomingDeprecation / provider / name / config 时 DB 会保留原值，不应误报变更
    expect(
      diffModelUpdateAudit({
        existing,
        next: {
          model: existing.model,
          testMode: existing.testMode,
          pricing: existing.pricing,
          requestUrl: existing.requestUrl,
          requestAuth: existing.requestAuth
        }
      })
    ).toBeUndefined();

    // 省略属于 optionalModelConfigFields 的 testMode / pricing / requestUrl / requestAuth 时会被 $unset，应计入变更
    expect(
      diffModelUpdateAudit({
        existing: { ...existing, testMode: true },
        next: { model: existing.model }
      })
    ).toEqual({
      changedFields: ['testMode', 'pricing', 'requestUrl', 'requestAuth']
    });
  });

  it('diffs channel updates against the current snapshot without reporting unchanged values or leaking secrets', () => {
    const existing = {
      name: 'OpenAI Primary',
      type: 1,
      key: 'sk-current-secret',
      base_url: 'https://api.openai.com/v1',
      models: ['gpt-4o'],
      model_mapping: { 'gpt-4o': 'gpt-4o' },
      priority: 10,
      status: 1 as const,
      sets: ['default'],
      configs: { chat_upstream_protocol: 'auto' }
    };

    expect(
      diffChannelUpdateAudit({
        existing,
        patch: {
          name: '  OpenAI Primary ',
          type: 1,
          key: 'sk-current-secret',
          base_url: 'https://api.openai.com/v1 ',
          models: ['gpt-4o'],
          model_mapping: { 'gpt-4o': 'gpt-4o' },
          priority: 10,
          status: 1,
          sets: ['default'],
          configs: { chat_upstream_protocol: 'auto' }
        }
      })
    ).toBeUndefined();

    const changed = diffChannelUpdateAudit({
      existing,
      patch: {
        name: 'OpenAI Backup',
        key: 'sk-rotated-secret',
        priority: 20
      }
    });
    expect(changed).toEqual({
      oldName: 'OpenAI Primary',
      newName: 'OpenAI Backup',
      changedFields: ['key', 'priority']
    });
    expect(JSON.stringify(changed)).not.toContain('sk-rotated-secret');
  });

  it('routes system scope to SYSTEM_ADMIN_AUDIT_TEAM_ID with persistent tmbId and team scope to caller team', async () => {
    await recordModelCreateAudit({
      channelType: 'system',
      audit: actor,
      models: [{ modelId: 'm1', name: 'GPT-4o', model: 'gpt-4o', provider: 'OpenAI' }],
      params: { model: 'gpt-4o', modelType: 'llm', provider: 'OpenAI', source: 'manual' }
    });

    expect(auditMocks.resolvePersistentAdminAuditTmbId).toHaveBeenCalledWith({
      userId: actor.userId,
      fallbackTmbId: actor.tmbId
    });
    expect(auditMocks.addAuditLog).toHaveBeenCalledWith({
      teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
      tmbId: '68ad85a7463006c963799f01',
      event: AdminAuditEventEnum.ADMIN_CREATE_MODEL,
      resources: [
        {
          type: AuditResourceTypeEnum.model,
          id: 'm1',
          name: 'GPT-4o',
          avatar: 'model/openai'
        }
      ],
      params: { model: 'gpt-4o', modelType: 'llm', provider: 'OpenAI', source: 'manual' }
    });

    auditMocks.addAuditLog.mockClear();
    auditMocks.resolvePersistentAdminAuditTmbId.mockClear();

    await recordChannelUpdateAudit({
      channelType: 'team',
      audit: actor,
      channel: { id: 7, name: 'Team OpenAI' },
      params: { changedFields: ['key', 'priority'] }
    });

    expect(auditMocks.resolvePersistentAdminAuditTmbId).not.toHaveBeenCalled();
    expect(auditMocks.addAuditLog).toHaveBeenCalledWith({
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      event: AuditEventEnum.UPDATE_MODEL_CHANNEL,
      resources: [
        {
          type: AuditResourceTypeEnum.modelChannel,
          id: '7',
          name: 'Team OpenAI'
        }
      ],
      params: { changedFields: ['key', 'priority'] }
    });
  });

  it('writes order events without details and writes admin-only & collaborator events correctly', async () => {
    await recordModelOrderAudit({ channelType: 'system', audit: actor });
    await recordModelOrderAudit({ channelType: 'team', audit: actor });
    await recordDefaultModelUpdateAudit({
      audit: actor,
      params: { changes: [{ slot: 'llm', oldName: 'A', newName: 'B' }] }
    });
    await recordImportModelsJsonAudit({
      audit: actor,
      params: { totalCount: 3, createdCount: 1, updatedCount: 2, removedCount: 0 }
    });
    await recordModelStatusConfigAudit({
      audit: actor,
      params: { enabled: true, intervalMinutes: 10, webhookUrlAction: 'updated' }
    });
    await recordModelCollaboratorAudit({
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      models: [{ modelId: 'm1', name: 'GPT-4o', model: 'gpt-4o', provider: 'OpenAI' }],
      params: { tmbList: ['Alice'], orgList: [], groupList: [] }
    });

    expect(auditMocks.addAuditLog).toHaveBeenNthCalledWith(1, {
      teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
      tmbId: '68ad85a7463006c963799f01',
      event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_ORDER,
      params: {}
    });
    expect(auditMocks.addAuditLog).toHaveBeenNthCalledWith(2, {
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      event: AuditEventEnum.UPDATE_MODEL_ORDER,
      params: {}
    });
    expect(auditMocks.addAuditLog).toHaveBeenNthCalledWith(3, {
      teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
      tmbId: '68ad85a7463006c963799f01',
      event: AdminAuditEventEnum.ADMIN_UPDATE_DEFAULT_MODEL,
      params: { changes: [{ slot: 'llm', oldName: 'A', newName: 'B' }] }
    });
    expect(auditMocks.addAuditLog).toHaveBeenNthCalledWith(4, {
      teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
      tmbId: '68ad85a7463006c963799f01',
      event: AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON,
      params: { totalCount: 3, createdCount: 1, updatedCount: 2, removedCount: 0 }
    });
    expect(auditMocks.addAuditLog).toHaveBeenNthCalledWith(5, {
      teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
      tmbId: '68ad85a7463006c963799f01',
      event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS_CONFIG,
      params: { enabled: true, intervalMinutes: 10, webhookUrlAction: 'updated' }
    });
    expect(auditMocks.addAuditLog).toHaveBeenNthCalledWith(6, {
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      event: AuditEventEnum.UPDATE_MODEL_COLLABORATOR,
      resources: [
        {
          type: AuditResourceTypeEnum.model,
          id: 'm1',
          name: 'GPT-4o',
          avatar: 'model/openai'
        }
      ],
      params: { tmbList: ['Alice'], orgList: [], groupList: [] }
    });
  });
});
