import { describe, expect, it, vi } from 'vitest';
import type { PluginToolSecretDomainDTO } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import { encryptSystemToolSecrets } from '@fastgpt/service/core/app/tool/systemTool/secrets';
import {
  PluginToolSecretService,
  resolveSystemToolInputConfig
} from '@fastgpt/service/core/plugin/secret/service';
import {
  evaluateToolSecretValues,
  normalizeToolSecretPluginId,
  normalizeToolSecretSource
} from '@fastgpt/service/core/plugin/secret/utils';
import { createMockPluginToolSecretRepo } from './testHelpers';

const makeSecretDoc = (
  overrides: Partial<PluginToolSecretDomainDTO> = {}
): PluginToolSecretDomainDTO => {
  const now = new Date('2026-12-02T10:00:00.000Z');
  return {
    _id: createEntityId(),
    teamId: createEntityId(),
    tmbId: createEntityId(),
    pluginId: 'dalle3',
    source: 'system',
    name: '生产密钥',
    secretsVal: encryptSystemToolSecrets({
      secretsVal: {
        apiKey: 'sk-live-123',
        baseUrl: 'https://api.example.com',
        oldField: 'legacy-ignored',
        timeout: 0,
        useProxy: false
      },
      secretKeys: new Set(['apiKey'])
    })!,
    createTime: now,
    updateTime: now,
    ...overrides
  };
};

describe('PluginToolSecretService & resolveSystemToolInputConfig', () => {
  it('normalizes toolId to parent pluginId and defaults source to system', () => {
    expect(normalizeToolSecretPluginId('systemTool-dalle3')).toBe('dalle3');
    expect(normalizeToolSecretPluginId('systemTool-github/createIssue')).toBe('github');
    expect(normalizeToolSecretPluginId('commercial-search/web')).toBe('search');
    expect(normalizeToolSecretPluginId('plainTool')).toBe('plainTool');

    expect(normalizeToolSecretSource()).toBe('system');
    expect(normalizeToolSecretSource('   ')).toBe('system');
    expect(normalizeToolSecretSource('teamId:team-1')).toBe('teamId:team-1');
  });

  it('filters extra fields, preserves 0/false, and reports missing required keys in evaluateToolSecretValues', () => {
    const inputList: InputConfigType[] = [
      { key: 'apiKey', label: 'API Key', inputType: 'secret', required: true },
      { key: 'baseUrl', label: 'Base URL', inputType: 'input', required: false },
      { key: 'timeout', label: 'Timeout', inputType: 'numberInput', required: true },
      { key: 'useProxy', label: 'Use Proxy', inputType: 'switch', required: true }
    ];

    const ok = evaluateToolSecretValues({
      decryptedValues: {
        apiKey: 'sk-1',
        timeout: 0,
        useProxy: false,
        deprecatedField: 'should-be-dropped'
      },
      inputList
    });
    expect(ok).toEqual({
      available: true,
      missingRequiredKeys: [],
      filteredValues: {
        apiKey: 'sk-1',
        timeout: 0,
        useProxy: false
      }
    });

    const missing = evaluateToolSecretValues({
      decryptedValues: {
        apiKey: '',
        useProxy: 'true'
      },
      inputList
    });
    expect(missing.available).toBe(false);
    expect(missing.missingRequiredKeys).toEqual(['apiKey', 'timeout']);
    expect(missing.filteredValues).toEqual({ useProxy: true });
  });

  it('resolves team secret, decrypts & filters by version schema, and sets useSystemKey=false', async () => {
    const secret = makeSecretDoc();
    const repo = createMockPluginToolSecretRepo({
      findById: vi.fn().mockResolvedValue(secret)
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    const inputList: InputConfigType[] = [
      { key: 'apiKey', label: 'API Key', inputType: 'secret', required: true },
      { key: 'baseUrl', label: 'Base URL', inputType: 'input', required: false },
      { key: 'timeout', label: 'Timeout', inputType: 'numberInput', required: true },
      { key: 'useProxy', label: 'Use Proxy', inputType: 'switch', required: true }
    ];

    // 子工具 ID 应归一到父级 pluginId，且不校验运行用户与创建者一致
    const result = await resolveSystemToolInputConfig({
      systemInputConfig: {
        type: SystemToolSecretInputTypeEnum.team,
        secretId: secret._id
      },
      teamId: secret.teamId,
      toolId: 'systemTool-dalle3/generate',
      runtimeToolSource: 'system',
      toolSecretsVal: { apiKey: 'platform-key' },
      inputList,
      secretService
    });

    expect(result).toEqual({
      inputConfigParams: {
        apiKey: 'sk-live-123',
        baseUrl: 'https://api.example.com',
        timeout: 0,
        useProxy: false
      },
      useSystemKey: false
    });
  });

  it('throws clear UserError when team secret is missing, deleted, mismatched, or missing required fields', async () => {
    const secret = makeSecretDoc({
      pluginId: 'dalle3',
      source: 'system',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { baseUrl: 'https://api.example.com' },
        secretKeys: new Set(['apiKey'])
      })!
    });
    const repo = createMockPluginToolSecretRepo({
      findById: vi.fn().mockResolvedValue(secret)
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    // Missing secretId
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: { type: SystemToolSecretInputTypeEnum.team, secretId: '  ' },
        teamId: secret.teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        secretService
      })
    ).rejects.toThrow(/missing/i);

    // Mismatched pluginId
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: { type: SystemToolSecretInputTypeEnum.team, secretId: secret._id },
        teamId: secret.teamId,
        toolId: 'systemTool-otherTool',
        runtimeToolSource: 'system',
        secretService
      })
    ).rejects.toThrow(/does not exist|deleted/i);

    // Mismatched source
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: { type: SystemToolSecretInputTypeEnum.team, secretId: secret._id },
        teamId: secret.teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: `teamId:${secret.teamId}`,
        secretService
      })
    ).rejects.toThrow(/does not exist|deleted/i);

    // Missing required field for current version
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: { type: SystemToolSecretInputTypeEnum.team, secretId: secret._id },
        teamId: secret.teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        inputList: [{ key: 'apiKey', label: 'API Key', inputType: 'secret', required: true }],
        secretService
      })
    ).rejects.toThrow(/apiKey/);

    // Deleted secret
    repo.findById.mockResolvedValueOnce(null);
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: { type: SystemToolSecretInputTypeEnum.team, secretId: secret._id },
        teamId: secret.teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        secretService
      })
    ).rejects.toThrow(/does not exist|deleted/i);
  });

  it('handles manual and system modes with expected useSystemKey billing flag', async () => {
    const manualRes = await resolveSystemToolInputConfig({
      systemInputConfig: {
        type: SystemToolSecretInputTypeEnum.manual,
        value: { apiKey: { value: 'manual-key' } }
      },
      teamId: createEntityId(),
      toolId: 'systemTool-dalle3',
      runtimeToolSource: 'system',
      inputList: [{ key: 'apiKey', label: 'API Key', inputType: 'secret', required: true }]
    });
    expect(manualRes).toEqual({
      inputConfigParams: { apiKey: 'manual-key' },
      useSystemKey: false
    });

    const systemRes = await resolveSystemToolInputConfig({
      systemInputConfig: { type: SystemToolSecretInputTypeEnum.system },
      teamId: createEntityId(),
      toolId: 'systemTool-dalle3',
      runtimeToolSource: 'system',
      toolSecretsVal: { apiKey: 'platform-key' }
    });
    expect(systemRes).toEqual({
      inputConfigParams: { apiKey: 'platform-key' },
      useSystemKey: true
    });

    const debugRes = await resolveSystemToolInputConfig({
      systemInputConfig: { type: SystemToolSecretInputTypeEnum.system },
      teamId: createEntityId(),
      toolId: 'systemTool-dalle3',
      runtimeToolSource: 'debug:tmbId:tmb-1',
      toolSecretsVal: { apiKey: 'platform-key' }
    });
    expect(debugRes).toEqual({
      inputConfigParams: {},
      useSystemKey: true
    });
  });
});
