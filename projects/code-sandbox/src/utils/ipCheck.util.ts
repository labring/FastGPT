import {
  createInternalAddressChecker,
  PRIVATE_URL_TEXT
} from '@fastgpt/global/common/system/network';
import { env } from '../env';

const truthyEnvValues = new Set(['true', '1', 'yes', 'y']);

const { isInternalAddress, isInternalResolvedIP, isAllowlistedOrigin } =
  createInternalAddressChecker({
    internalIpAllowlist: () => env.INTERNAL_IP_ALLOWLIST,
    checkInternalIp: () => {
      const raw = process.env.CHECK_INTERNAL_IP;
      return raw === undefined ? env.CHECK_INTERNAL_IP : truthyEnvValues.has(raw.toLowerCase());
    }
  });

export { isInternalAddress, isInternalResolvedIP, isAllowlistedOrigin, PRIVATE_URL_TEXT };
