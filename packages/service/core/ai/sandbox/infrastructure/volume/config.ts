/**
 * 沙盒原子层：读取 volume-manager 连接配置。
 *
 * 只做实例配置校验和配置返回，不发起 volume 或 sandbox 操作。
 */
import { getAgentSandboxOpenSandboxConfig } from '../../config';

export type VolumeManagerConfig = {
  url: string;
  token?: string;
  volumeNamePrefix: string;
};

/**
 * 读取 volume-manager 连接配置。
 *
 * 连接信息以实例配置 subservice.agentSandbox 为权威；单次建卷容量由业务调用方按策略传入。
 */
export function getVolumeManagerEnvConfig(): VolumeManagerConfig {
  const opensandbox = getAgentSandboxOpenSandboxConfig();
  if (!opensandbox.volumeManagerUrl) {
    throw new Error('Configure the volume manager URL in Agent Sandbox admin settings');
  }

  return {
    url: opensandbox.volumeManagerUrl,
    token: opensandbox.volumeManagerToken,
    volumeNamePrefix: opensandbox.volumeNamePrefix
  };
}
