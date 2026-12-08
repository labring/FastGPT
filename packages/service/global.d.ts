import type { FastGPTFeConfigsType } from '@fastgpt/global/common/system/types';
import type { SystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import type { WorkerNameEnum } from './worker/utils';

declare global {
  var countTrackQueue: Map<string, { event: string; count: number; data: Record<string, any> }>;
  var systemInitBufferId: string | undefined;
  var systemInstanceConfig: SystemInstanceConfig | undefined;

  var systemVersion: string;
  var feConfigs: FastGPTFeConfigsType;
  /** Pro 进程读取统一快照中的 SSO 状态；App 未注入时通过服务间接口读取。 */
  var getSsoConfiguredHandler: (() => boolean | Promise<boolean>) | undefined;
  var agentUserTmbIds: ReadonlySet<string> | undefined;

  /** 本机受控回环的内部凭据：进程级随机值，仅服务端可签发与校验。 */
  var fastgptInternalLoopbackToken: string | undefined;

  /** 当前进程是否托管 `/api/system/file/d` 下载路由：仅 App 入口声明，Pro 等独立服务不声明。 */
  var fastgptHostsS3DownloadRoute: boolean | undefined;

  // 不同 worker name 对应不同 Props/Response 泛型，注册表只负责保存实例，读取处再按 name 收窄。
  var workerPoll: Partial<Record<WorkerNameEnum, unknown>>;
}

export {};
