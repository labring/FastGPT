import { isProVersion } from '@fastgpt/service/common/system/constants';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { SandboxCodeTypeEnum } from '@fastgpt/global/core/workflow/template/system/sandbox/constants';
import { postHealth } from '@fastgpt/service/thirdProvider/fastgptPro/api';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { checkRedisHealth } from '@fastgpt/dal/redis';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { InitialErrorEnum } from '@fastgpt/service/common/system/constants';
import { loadModelProviders } from '@fastgpt/service/thirdProvider/fastgptPlugin/model';
import { codeSandbox, isCodeSandboxConfigured } from '@fastgpt/service/thirdProvider/codeSandbox';

export const instrumentationCheck = async () => {
  const logger = getLogger(LogCategories.SYSTEM);
  logger.info('instrumentation check start');
  /* infra */
  // vectorDB - 已验证
  // mongo - 已验证
  // redis
  try {
    await checkRedisHealth();
  } catch (error) {
    return Promise.reject(`[${InitialErrorEnum.REDIS_ERROR}] Redis: ${getErrText(error)}`);
  }
  // s3
  try {
    await global.s3BucketMap[S3Buckets.public].checkBucketHealth();
  } catch (error) {
    return Promise.reject(`[${InitialErrorEnum.S3_ERROR}] public bucket: ${getErrText(error)}`);
  }
  try {
    await global.s3BucketMap[S3Buckets.private].checkBucketHealth();
  } catch (error) {
    return Promise.reject(`[${InitialErrorEnum.S3_ERROR}] private bucket: ${getErrText(error)}`);
  }

  /* server */
  // plugin
  try {
    await loadModelProviders();
  } catch (error) {
    const message = `[${InitialErrorEnum.PLUGIN_ERROR}]: ${getErrText(error)}`;
    logger.error(message);
    return Promise.reject(message);
  }

  // pro
  if (isProVersion()) {
    try {
      const data = await postHealth();
      if (!data.auth) {
        throw new Error('PRO_TOKEN is invalid');
      }
    } catch (error) {
      const message = `[${InitialErrorEnum.PRO_ERROR}]: ${getErrText(error)}`;
      // 仅记录脱敏后的文本，避免无响应时 AxiosError.config.headers 中的 PRO_TOKEN 被 OTel 导出。
      logger.error(message);
      return Promise.reject(message);
    }
  }

  // sandbox
  if (isCodeSandboxConfigured()) {
    try {
      await codeSandbox.runCode({
        codeType: SandboxCodeTypeEnum.py,
        code: `def main():
    print("Hello, World!")
    return {}`,
        variables: {}
      });
    } catch (error) {
      logger.warn(`[${InitialErrorEnum.SANDBOX_ERROR}]: ${getErrText(error)}`);
    }
  }

  logger.info('instrumentation check finish');
};
