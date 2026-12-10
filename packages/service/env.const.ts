import { strictEnum } from '@fastgpt/global/common/zod/enum';

// 系统最大字符串处理长度
export const SYSTEM_STRING_LENGTH_UNIT = 1_000_000;

// Log 枚举
export const LogLevelSchema = strictEnum(['trace', 'debug', 'info', 'warning', 'error', 'fatal'], {
  reason: '启动期日志级别环境变量强校验，非法值须 fail-fast'
});

// S3
export const StorageCosProtocolSchema = strictEnum(['https:', 'http:'], {
  reason: '启动期 COS 协议环境变量强校验，非法值须 fail-fast'
});
