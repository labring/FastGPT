import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { buildBackupErrorLogFields } from '@fastgpt/service/core/ai/sandbox/application/backup';
import { CommandExecutionError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import {
  getAgentSandboxCommonConfig,
  getAgentSandboxDiskBytes,
  getAgentSandboxLifecycleConcurrency,
  getAgentSandboxOpenSandboxConfig,
  getAgentSandboxPeriodicBackupIntervalMinutes,
  getAgentSandboxProxyConfig,
  getAgentSandboxStorageSizeGi,
  getInitialSandboxVolumeStorageSize,
  getSkillPackageMaxBytes,
  isAgentSandboxEnabled,
  isAgentSandboxOpenSandboxConfigured
} from '@fastgpt/service/core/ai/sandbox/config';

describe('agent sandbox config', () => {
  beforeEach(() => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('derives and normalizes storage limits separately for app vs dev/debug sandboxes', () => {
    const common = getTestInstanceConfig().subservice.agentSandbox.common;
    const opensandbox = getTestInstanceConfig().subservice.agentSandbox.opensandbox;
    common.storageSizeGi = 2;
    common.devStorageSizeGi = 5;

    expect(getAgentSandboxStorageSizeGi()).toBe(2);
    expect(getAgentSandboxStorageSizeGi(ChatSourceTypeEnum.app)).toBe(2);
    expect(getAgentSandboxStorageSizeGi(ChatSourceTypeEnum.skillEdit)).toBe(5);
    expect(getAgentSandboxStorageSizeGi(ChatSourceTypeEnum.workflowBuilder)).toBe(5);

    expect(getAgentSandboxDiskBytes()).toBe(2 * 1024 * 1024 * 1024);
    expect(getAgentSandboxDiskBytes(ChatSourceTypeEnum.app)).toBe(2 * 1024 * 1024 * 1024);
    expect(getAgentSandboxDiskBytes(ChatSourceTypeEnum.skillEdit)).toBe(5 * 1024 * 1024 * 1024);
    expect(getAgentSandboxDiskBytes(ChatSourceTypeEnum.workflowBuilder)).toBe(
      5 * 1024 * 1024 * 1024
    );
    expect(getSkillPackageMaxBytes()).toBe(5 * 1024 * 1024 * 1024);

    expect(getInitialSandboxVolumeStorageSize(ChatSourceTypeEnum.app)).toBe('2Gi');
    expect(getInitialSandboxVolumeStorageSize(ChatSourceTypeEnum.skillEdit)).toBe('5Gi');
    expect(getInitialSandboxVolumeStorageSize(ChatSourceTypeEnum.workflowBuilder)).toBe('5Gi');

    // 开启动态扩容且为 kubernetes 运行时才按 1Gi 起卷；Docker 不受影响。
    opensandbox.runtime = 'kubernetes';
    opensandbox.enableDynamicPvcResize = true;
    expect(getInitialSandboxVolumeStorageSize(ChatSourceTypeEnum.app)).toBe('1Gi');
    expect(getInitialSandboxVolumeStorageSize(ChatSourceTypeEnum.skillEdit)).toBe('1Gi');
    opensandbox.runtime = 'docker';
    expect(getInitialSandboxVolumeStorageSize(ChatSourceTypeEnum.app)).toBe('2Gi');

    // 遗留小数或非法值统一在配置出口向上取整且最低 1Gi。
    common.storageSizeGi = 1.5;
    common.devStorageSizeGi = 0;
    expect(getAgentSandboxStorageSizeGi(ChatSourceTypeEnum.app)).toBe(2);
    expect(getAgentSandboxStorageSizeGi(ChatSourceTypeEnum.skillEdit)).toBe(1);
    common.storageSizeGi = Number.NaN;
    expect(getAgentSandboxStorageSizeGi(ChatSourceTypeEnum.app)).toBe(1);
  });

  it('reads lifecycle thresholds and quotas from instance config without env revival', () => {
    vi.stubEnv('AGENT_SANDBOX_MAX_PER_TEAM', '5');
    const common = getTestInstanceConfig().subservice.agentSandbox.common;
    common.suspendMinutes = 90;
    common.archiveInactiveDays = 14;
    common.maxEditDebug = 42;
    common.maxPerTeam = 5;

    expect(getAgentSandboxCommonConfig()).toMatchObject({
      suspendMinutes: 90,
      archiveInactiveDays: 14,
      maxEditDebug: 42,
      maxPerTeam: 5
    });

    common.maxPerTeam = null;
    expect(getAgentSandboxCommonConfig().maxPerTeam).toBeNull();

    // 后台生命周期任务并发默认 10，支持热更新并对越界/非法快照值归一化至 [1, 100]。
    expect(getAgentSandboxLifecycleConcurrency()).toBe(10);
    for (const [input, expected] of [
      [24, 24],
      [0, 1],
      [250, 100],
      [6.8, 6],
      [Number.NaN, 10]
    ] as const) {
      common.lifecycleConcurrency = input;
      expect(getAgentSandboxLifecycleConcurrency()).toBe(expected);
    }

    // 定时 S3 备份周期固定按 suspendMinutes / 2 推导且最低 30 分钟，随 suspendMinutes 热生效。
    for (const [s, e] of [
      [20, 30],
      [60, 30],
      [90, 45],
      [120, 60],
      [Number.NaN, 30]
    ]) {
      common.suspendMinutes = s;
      expect(getAgentSandboxPeriodicBackupIntervalMinutes()).toBe(e);
    }

    // 脱敏结构化日志：校验安全错误名、剥离 V8 多行消息头并逐帧脱敏，绝不泄露凭据或原始命令。
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.apiKey = 'super-secret-api-key';
    const f = buildBackupErrorLogFields(
      new CommandExecutionError('exit 1: super-secret-api-key', {
        command: 'curl -H super-secret-api-key'
      }),
      { sandboxId: 'sb-1', operation: 'pre_stop_backup' }
    );
    const fakeFrameErr = new Error('boom\n    at https://user:secret@host/path\nend');
    fakeFrameErr.name = 'Bad\nName super-secret-api-key';
    const f2 = buildBackupErrorLogFields(fakeFrameErr, { sandboxId: 'sb-2' });
    const dump = (e: unknown) => (e instanceof Error ? `${e.name}|${e.message}|${e.stack}` : '');
    const [s1, s2] = [dump(f.error), dump(f2.error)];
    expect([
      f.sandboxId,
      f.operation,
      f.errorCategory,
      s1.startsWith('CommandExecutionError|') && s1.includes('at '),
      s1.includes('super-secret-api-key') || s1.includes('curl -H'),
      s2.startsWith('Error|') && s2.includes('at '),
      s2.includes('user:secret') || s2.includes('Bad')
    ]).toEqual(['sb-1', 'pre_stop_backup', 'unknown', true, false, true, false]);
  });

  it('reads runtime readiness and proxy fields strictly from the live snapshot without legacy ENV', () => {
    vi.stubEnv('AGENT_SANDBOX_PROXY_URL', 'wss://legacy.test');
    vi.stubEnv('AGENT_SANDBOX_PREVIEW_PROXY_URL', 'https://legacy.test');
    vi.stubEnv('AGENT_SANDBOX_PROXY_SECRET', 'legacy_secret_32_characters_minimum');
    expect(isAgentSandboxEnabled()).toBe(false);
    expect(isAgentSandboxOpenSandboxConfigured()).toBe(false);
    expect(getAgentSandboxProxyConfig()).toEqual({ wsUrl: '', previewUrl: '', secret: '' });

    const sandbox = getTestInstanceConfig().subservice.agentSandbox;
    sandbox.enabled = true;
    sandbox.opensandbox.baseUrl = 'https://opensandbox.example.com';
    sandbox.opensandbox.apiKey = 'test-key';
    Object.assign(sandbox.proxy, {
      wsUrl: 'wss://current.test',
      previewUrl: 'https://preview.test',
      secret: 'current_secret_32_characters_minimum'
    });

    expect(isAgentSandboxEnabled()).toBe(true);
    expect(isAgentSandboxOpenSandboxConfigured()).toBe(true);
    expect(getAgentSandboxOpenSandboxConfig()).toMatchObject({
      baseUrl: 'https://opensandbox.example.com',
      apiKey: 'test-key'
    });
    expect(getAgentSandboxProxyConfig().wsUrl).toBe('wss://current.test');
    sandbox.proxy.wsUrl = 'wss://updated.test';
    expect(getAgentSandboxProxyConfig().wsUrl).toBe('wss://updated.test');
  });
});
