import {
  createInternalAddressChecker,
  PRIVATE_URL_TEXT
} from '@fastgpt/global/common/system/network';
import { env } from '../env';

const truthyEnvValues = new Set(['true', '1', 'yes', 'y']);

/** 仅父进程持有任务级规则，不写入环境变量或子进程消息。 */
export const createSandboxAddressChecker = (rules?: string[]) =>
  createInternalAddressChecker({
    internalIpAllowlist: () => rules ?? [],
    checkInternalIp: () => {
      if (rules !== undefined) return true;
      const raw = process.env.CHECK_INTERNAL_IP;
      return raw === undefined ? env.CHECK_INTERNAL_IP : truthyEnvValues.has(raw.toLowerCase());
    }
  });

export const { isInternalAddress, isInternalResolvedIP } = createSandboxAddressChecker();
export { PRIVATE_URL_TEXT };
