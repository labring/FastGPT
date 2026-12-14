import { strictEnum } from '../zod/enum';

/** 跨服务共享的启动期日志级别环境变量契约（`packages/service` 与 `projects/marketplace` 共用）。 */
export const LogLevelSchema = strictEnum(['trace', 'debug', 'info', 'warning', 'error', 'fatal'], {
  reason: '启动期日志级别环境变量强校验，非法配置必须快速失败'
});

/** 跨服务共享的启动期 COS 协议环境变量契约（`packages/service` 与 `projects/marketplace` 共用）。 */
export const StorageCosProtocolSchema = strictEnum(['https:', 'http:'], {
  reason: '启动期 COS 协议环境变量强校验，非法协议配置必须快速失败'
});
