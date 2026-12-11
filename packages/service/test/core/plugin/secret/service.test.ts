import { describe, expect, it, vi } from 'vitest';
import type { PluginToolSecretDomainDTO } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import { computedSystemToolUsage } from '@fastgpt/service/core/app/tool/runtime/utils';
import { encryptSystemToolSecrets } from '@fastgpt/service/core/app/tool/systemTool/secrets';
import { normalizeToolSecretPluginId } from '@fastgpt/global/core/plugin/secret/utils';
import {
  PluginToolSecretService,
  resolveSystemToolInputConfig
} from '@fastgpt/service/core/plugin/secret/service';
import {
  evaluateToolSecretValues,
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
  it('normalizes toolId to parent pluginId idempotently (including hyphenated IDs) and defaults source to system', () => {
    expect(normalizeToolSecretPluginId('systemTool-dalle3')).toBe('dalle3');
    expect(normalizeToolSecretPluginId('systemTool-github/createIssue')).toBe('github');
    expect(normalizeToolSecretPluginId('commercial-search/web')).toBe('search');
    expect(normalizeToolSecretPluginId('plainTool')).toBe('plainTool');

    // 带连字符插件 ID：前缀、无前缀、子工具及二次归一化均应幂等返回父级 ID
    expect(normalizeToolSecretPluginId('systemTool-bocha-search')).toBe('bocha-search');
    expect(normalizeToolSecretPluginId('bocha-search')).toBe('bocha-search');
    expect(normalizeToolSecretPluginId('systemTool-bocha-search/web-search')).toBe('bocha-search');
    expect(normalizeToolSecretPluginId('bocha-search/web-search')).toBe('bocha-search');
    expect(normalizeToolSecretPluginId('commercial-my-tool/sub')).toBe('my-tool');
    expect(normalizeToolSecretPluginId('community-old-tool/sub')).toBe('old-tool');
    expect(
      normalizeToolSecretPluginId(normalizeToolSecretPluginId('systemTool-bocha-search'))
    ).toBe('bocha-search');
    expect(() => normalizeToolSecretPluginId('systemTool-')).toThrow('toolId not found');

    // 系统工具本身带 http- / mcp- / personal- 前缀时，传入 system 来源不得误剥离
    expect(normalizeToolSecretPluginId('systemTool-http-search', 'system')).toBe('http-search');
    expect(normalizeToolSecretPluginId('http-search', 'system')).toBe('http-search');
    expect(normalizeToolSecretPluginId('http-search/web', 'system')).toBe('http-search');
    expect(normalizeToolSecretPluginId('systemTool-http-search/web', 'system')).toBe('http-search');
    expect(normalizeToolSecretPluginId('mcp-bridge', 'system')).toBe('mcp-bridge');
    expect(normalizeToolSecretPluginId('personal-note', 'teamId:team-1')).toBe('personal-note');
    expect(
      normalizeToolSecretPluginId(
        normalizeToolSecretPluginId('systemTool-http-search', 'system'),
        'system'
      )
    ).toBe('http-search');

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
  it('normalizes uppercase 24-hex secretId and rejects malformed secretId before querying repo', async () => {
    const secret = makeSecretDoc({ _id: '68ad85a7463006c963799a10' });
    const repo = createMockPluginToolSecretRepo({
      findById: vi.fn().mockResolvedValue(secret)
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    const res = await resolveSystemToolInputConfig({
      systemInputConfig: {
        type: SystemToolSecretInputTypeEnum.team,
        secretId: `  ${secret._id.toUpperCase()}  `
      },
      teamId: secret.teamId,
      toolId: 'systemTool-dalle3',
      runtimeToolSource: 'system',
      inputList: [{ key: 'apiKey', label: 'API Key', inputType: 'secret', required: true }],
      secretService
    });
    expect(repo.findById).toHaveBeenCalledWith({ id: secret._id, teamId: secret.teamId });
    expect(res).toEqual({
      inputConfigParams: { apiKey: 'sk-live-123' },
      useSystemKey: false
    });

    repo.findById.mockClear();
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: {
          type: SystemToolSecretInputTypeEnum.team,
          secretId: 'not-a-valid-entity-id'
        },
        teamId: secret.teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        secretService
      })
    ).rejects.toThrow(/does not exist|deleted/i);
    expect(repo.findById).not.toHaveBeenCalled();
  });

  it('rejects system secret on team plugins, reset platform secrets, and unactivated required-secret tools', async () => {
    const teamId = createEntityId();
    const inputList: InputConfigType[] = [
      { key: 'apiKey', label: 'API Key', inputType: 'secret', required: true }
    ];

    // 团队自安装插件禁止 system 类型
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: { type: SystemToolSecretInputTypeEnum.system },
        teamId,
        toolId: 'systemTool-teamPlugin',
        runtimeToolSource: `teamId:${teamId}`,
        toolSecretsVal: { apiKey: 'should-not-be-used' },
        inputList
      })
    ).rejects.toThrow(/Team plugins do not support system secrets/i);

    // 平台系统密钥被重置（toolSecretsVal 为空）时，已绑定 system 的节点报错
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: { type: SystemToolSecretInputTypeEnum.system },
        teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        toolSecretsVal: undefined,
        inputList
      })
    ).rejects.toThrow(/reset|not configured/i);

    // 历史兼容（方案 A）：非团队插件在缺省 systemInputConfig 时，若平台系统密钥已配置且满足必填项，沿用系统密钥与系统计费
    const legacyFallbackRes = await resolveSystemToolInputConfig({
      systemInputConfig: undefined,
      teamId,
      toolId: 'systemTool-dalle3',
      runtimeToolSource: 'system',
      toolSecretsVal: { apiKey: 'platform-key' },
      inputList
    });
    expect(legacyFallbackRes).toEqual({
      inputConfigParams: { apiKey: 'platform-key' },
      useSystemKey: true
    });

    // 非团队插件在缺省 systemInputConfig 且未配置/缺少必填平台系统密钥时，仍直接报错
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: undefined,
        teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        toolSecretsVal: undefined,
        inputList
      })
    ).rejects.toThrow(/not configured/i);
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: undefined,
        teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        toolSecretsVal: { baseUrl: 'https://only-optional.example.com' },
        inputList
      })
    ).rejects.toThrow(/not configured/i);

    // 团队自安装插件在缺省 systemInputConfig 时即使传入 toolSecretsVal 也绝不回退到系统密钥
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: undefined,
        teamId,
        toolId: 'systemTool-teamPlugin',
        runtimeToolSource: `teamId:${teamId}`,
        toolSecretsVal: { apiKey: 'should-not-be-used' },
        inputList
      })
    ).rejects.toThrow(/not configured/i);

    // 免激活工具（无必填密钥字段）缺省放行
    const noRequiredRes = await resolveSystemToolInputConfig({
      systemInputConfig: undefined,
      teamId,
      toolId: 'systemTool-freeTool',
      runtimeToolSource: 'system',
      inputList: []
    });
    expect(noRequiredRes).toEqual({
      inputConfigParams: {},
      useSystemKey: true
    });
  });

  it('distinguishes explicitly unconfigured state from legacy undefined fallback and billing', async () => {
    const teamId = createEntityId();
    const requiredInputList: InputConfigType[] = [
      { key: 'apiKey', label: 'API Key', inputType: 'secret', required: true }
    ];
    const optionalInputList: InputConfigType[] = [
      { key: 'apiKey', label: 'API Key', inputType: 'secret', required: false }
    ];
    const toolPricing = { currentCost: 1, systemKeyCost: 5 };

    // 显式未激活态（有必填项）：即使平台系统密钥已配置，也直接报错且绝不回退平台密钥
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: {
          type: SystemToolSecretInputTypeEnum.manual,
          value: {},
          unconfigured: true
        },
        teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        toolSecretsVal: { apiKey: 'platform-key' },
        inputList: requiredInputList
      })
    ).rejects.toThrow(/not configured/i);

    // 显式未激活态（仅可选项）：不读取平台系统密钥、不收取系统密钥费（费用 1 而非 6）
    const unconfiguredOptional = await resolveSystemToolInputConfig({
      systemInputConfig: {
        type: SystemToolSecretInputTypeEnum.manual,
        value: {},
        unconfigured: true
      },
      teamId,
      toolId: 'systemTool-dalle3',
      runtimeToolSource: 'system',
      toolSecretsVal: { apiKey: 'platform-key' },
      inputList: optionalInputList
    });
    expect(unconfiguredOptional).toEqual({
      inputConfigParams: {},
      useSystemKey: false
    });
    expect(
      computedSystemToolUsage({
        tool: toolPricing,
        useSystemKey: unconfiguredOptional.useSystemKey
      })
    ).toBe(1);

    // 未知非空模式：直接报错，绝不静默降级启用平台系统密钥
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: { type: 'unknown_future_mode' as any },
        teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        toolSecretsVal: { apiKey: 'platform-key' },
        inputList: optionalInputList
      })
    ).rejects.toThrow(/not configured/i);

    // 真正的 v4.18.0 历史缺省（undefined）：沿用平台系统密钥并计入系统密钥费（1 + 5 = 6）
    const legacyFallback = await resolveSystemToolInputConfig({
      systemInputConfig: undefined,
      teamId,
      toolId: 'systemTool-dalle3',
      runtimeToolSource: 'system',
      toolSecretsVal: { apiKey: 'platform-key' },
      inputList: requiredInputList
    });
    expect(legacyFallback).toEqual({
      inputConfigParams: { apiKey: 'platform-key' },
      useSystemKey: true
    });
    expect(
      computedSystemToolUsage({ tool: toolPricing, useSystemKey: legacyFallback.useSystemKey })
    ).toBe(6);
  });

  it('passes pre-normalized pluginId cleanly in PluginToolSecretService and resolves http-prefixed system tool secrets', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const secret = makeSecretDoc({
      teamId,
      pluginId: 'http-search',
      source: 'system'
    });
    const repo = createMockPluginToolSecretRepo({
      findById: vi.fn().mockResolvedValue(secret),
      listAccessibleByTool: vi.fn().mockResolvedValue([secret]),
      create: vi.fn().mockResolvedValue(secret)
    });
    const service = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    await service.listAccessibleByTool({
      teamId,
      tmbId,
      source: 'system',
      pluginId: 'http-search'
    });
    expect(repo.listAccessibleByTool).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'http-search', source: 'system' })
    );

    await service.create({
      data: {
        teamId,
        tmbId,
        pluginId: 'http-search',
        source: 'system',
        name: 'HTTP System Secret',
        secretsVal: secret.secretsVal
      }
    });
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ pluginId: 'http-search', source: 'system' })
      })
    );

    const resolved = await resolveSystemToolInputConfig({
      systemInputConfig: {
        type: SystemToolSecretInputTypeEnum.team,
        secretId: secret._id
      },
      teamId,
      toolId: 'systemTool-http-search/web',
      runtimeToolSource: 'system',
      inputList: [{ key: 'apiKey', label: 'API Key', inputType: 'secret', required: true }],
      secretService: service
    });
    expect(resolved).toEqual({
      inputConfigParams: { apiKey: 'sk-live-123' },
      useSystemKey: false
    });
  });
});
