import dnsCallback, {
  type LookupAddress,
  type LookupAllOptions,
  type LookupOptions
} from 'node:dns';
import dns from 'dns/promises';
import { vi } from 'vitest';

type PromiseLookupAllHost = {
  lookup: (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>;
};

type CallbackLookupFn = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family: number
) => void;

type CallbackLookupHost = {
  lookup: (hostname: string, options: LookupOptions, callback: CallbackLookupFn) => void;
};

const isLookupCallback = (value: unknown): value is CallbackLookupFn => typeof value === 'function';

const hasLookupAllOption = (value: unknown): value is { all: true } =>
  typeof value === 'object' && value !== null && 'all' in value && value.all === true;

/**
 * 模拟 DNS Rebinding：首轮 `dns.resolve4/6` 返回公网地址通过预检，
 * 建连阶段 `dns.lookup` 改为返回目标内网/回环地址。
 *
 * `includeCallbackLookup` 为 true 时同步 stub `node:dns` 回调版 `lookup`，
 * 确保若 safe axios 的 IP pinning 被绕过，底层 HTTP 请求会真实打向本地桩服务。
 */
export const mockDnsRebinding = ({
  initialIpv4 = ['8.8.8.8'],
  rebindAddresses = [{ address: '127.0.0.1', family: 4 }],
  includeCallbackLookup = false
}: {
  initialIpv4?: string[];
  rebindAddresses?: LookupAddress[];
  includeCallbackLookup?: boolean;
} = {}) => {
  vi.spyOn(dns, 'resolve4').mockResolvedValue(initialIpv4);
  vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('No AAAA records'));

  const promiseLookupHost: PromiseLookupAllHost = dns;
  vi.spyOn(promiseLookupHost, 'lookup').mockResolvedValue(rebindAddresses);

  if (!includeCallbackLookup) {
    return;
  }

  const callbackLookupHost: CallbackLookupHost = dnsCallback;
  vi.spyOn(callbackLookupHost, 'lookup').mockImplementation(
    (_hostname: string, optionsOrCallback: unknown, maybeCallback?: unknown) => {
      const callback = isLookupCallback(optionsOrCallback)
        ? optionsOrCallback
        : isLookupCallback(maybeCallback)
          ? maybeCallback
          : undefined;
      if (!callback) return;

      if (hasLookupAllOption(optionsOrCallback)) {
        callback(null, rebindAddresses, 0);
        return;
      }

      const [first] = rebindAddresses;
      if (!first) return;
      callback(null, first.address, first.family);
    }
  );
};
