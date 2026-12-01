import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  getAgentSandboxCommonConfig,
  getAgentSandboxDiskBytes,
  getAgentSandboxOpenSandboxConfig,
  getAgentSandboxProxyConfig,
  getAgentSandboxStorageSizeGi,
  getInitialSandboxVolumeStorageSize,
  getSkillPackageMaxBytes,
  isAgentSandboxEnabled,
  isAgentSandboxOpenSandboxConfigured
} from '@fastgpt/service/core/ai/sandbox/config';

// 需要验证实例配置优先的用例在用例内直接覆写快照叶子。
(global as any).systemInstanceConfig = createDefaultInstanceConfig();

describe('agent sandbox config', () => {
  const originalAgentSandboxStorageSize =
    getTestInstanceConfig().subservice.agentSandbox.common.storageSizeGi;
  const originalAgentSandboxDevStorageSize =
    getTestInstanceConfig().subservice.agentSandbox.common.devStorageSizeGi;
  const originalAgentSandboxSuspendMinutes =
    getTestInstanceConfig().subservice.agentSandbox.common.suspendMinutes;
  const originalAgentSandboxArchiveInactiveDays =
    getTestInstanceConfig().subservice.agentSandbox.common.archiveInactiveDays;
  const originalAgentSandboxMax =
    getTestInstanceConfig().subservice.agentSandbox.common.maxEditDebug;
  const originalAgentSandboxMaxPerTeam =
    getTestInstanceConfig().subservice.agentSandbox.common.maxPerTeam;
  const originalProxy = { ...getAgentSandboxProxyConfig() };

  afterEach(() => {
    getTestInstanceConfig().subservice.agentSandbox.enabled = false;
    getTestInstanceConfig().subservice.agentSandbox.common.storageSizeGi =
      originalAgentSandboxStorageSize;
    getTestInstanceConfig().subservice.agentSandbox.common.devStorageSizeGi =
      originalAgentSandboxDevStorageSize;
    getTestInstanceConfig().subservice.agentSandbox.common.suspendMinutes =
      originalAgentSandboxSuspendMinutes;
    getTestInstanceConfig().subservice.agentSandbox.common.archiveInactiveDays =
      originalAgentSandboxArchiveInactiveDays;
    getTestInstanceConfig().subservice.agentSandbox.common.maxEditDebug = originalAgentSandboxMax;
    getTestInstanceConfig().subservice.agentSandbox.common.maxPerTeam =
      originalAgentSandboxMaxPerTeam;
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.baseUrl = '';
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.apiKey = '';
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.runtime = 'docker';
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.enableDynamicPvcResize = false;
    getTestInstanceConfig().subservice.agentSandbox.proxy = { ...originalProxy };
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
  });

  it('reads the enabled switch and OpenSandbox readiness from instance config', () => {
    expect(isAgentSandboxEnabled()).toBe(false);
    expect(isAgentSandboxOpenSandboxConfigured()).toBe(false);

    const snapshot = createDefaultInstanceConfig() as any;
    snapshot.subservice.agentSandbox.enabled = true;
    snapshot.subservice.agentSandbox.opensandbox.baseUrl = 'https://opensandbox.example.com';
    snapshot.subservice.agentSandbox.opensandbox.apiKey = 'test-key';
    (global as any).systemInstanceConfig = snapshot;

    expect(isAgentSandboxEnabled()).toBe(true);
    expect(isAgentSandboxOpenSandboxConfigured()).toBe(true);
    expect(getAgentSandboxOpenSandboxConfig()).toMatchObject({
      baseUrl: 'https://opensandbox.example.com',
      apiKey: 'test-key'
    });
  });
});

describe('Agent Sandbox proxy configuration', () => {
  afterEach(() => {
    getTestInstanceConfig().subservice.agentSandbox.proxy = {
      wsUrl: '',
      previewUrl: '',
      secret: ''
    };
    vi.unstubAllEnvs();
  });

  it('reads proxy fields only from the live instance snapshot and ignores legacy ENV', () => {
    vi.stubEnv('AGENT_SANDBOX_PROXY_URL', 'wss://legacy.test');
    vi.stubEnv('AGENT_SANDBOX_PREVIEW_PROXY_URL', 'https://legacy.test');
    vi.stubEnv('AGENT_SANDBOX_PROXY_SECRET', 'legacy_secret_32_characters_minimum');
    expect(getAgentSandboxProxyConfig()).toEqual({ wsUrl: '', previewUrl: '', secret: '' });

    Object.assign(getTestInstanceConfig().subservice.agentSandbox.proxy, {
      wsUrl: 'wss://current.test',
      previewUrl: 'https://preview.test',
      secret: 'current_secret_32_characters_minimum'
    });
    expect(getAgentSandboxProxyConfig().wsUrl).toBe('wss://current.test');
    getTestInstanceConfig().subservice.agentSandbox.proxy.wsUrl = 'wss://updated.test';
    expect(getAgentSandboxProxyConfig().wsUrl).toBe('wss://updated.test');
  });
});
