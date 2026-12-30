import dns from 'dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createInternalAddressChecker } from '@fastgpt/global/common/system/network';
import {
  getDomainDefaultConfig,
  parseAdminDomainOverrides
} from '@fastgpt/global/common/system/config/schema';

describe('实例内网访问白名单', () => {
  afterEach(() => vi.restoreAllMocks());

  it('旧配置不添加例外，管理员保存只接受精确来源或单层子域', () => {
    expect(getDomainDefaultConfig('security').internalIpAllowlist).toEqual([]);
    const save = (internalIpAllowlist: string[]) =>
      parseAdminDomainOverrides({ domain: 'security', overrides: { internalIpAllowlist } });
    const rules = ['https://*.apps.example.org:8443', 'http://10.20.30.40', 'https://[fd00::1]'];
    expect(save(rules)).toEqual({ internalIpAllowlist: rules });
    for (const invalid of [
      '*',
      'https://*',
      'https://*.com',
      'https://*.10.20.30.40',
      'https://*.[fd00::1]',
      'https://*.co.uk',
      'https://*.github.io',
      'https://a*.example.org',
      'https://example.org:*',
      'https://example.org/api',
      'https://user@example.org',
      'ftp://example.org'
    ]) {
      try {
        save([...rules, invalid]);
      } catch (error) {
        if (!(error instanceof ZodError)) throw error;
        expect(error.issues, invalid).toMatchObject([
          { code: 'custom', path: ['internalIpAllowlist', rules.length] }
        ]);
        continue;
      }
      expect.fail(`非法来源不应通过校验：${invalid}`);
    }
  });

  it('主站最多保存 100 条、每条 1000 字符，超限的旧名单整份失效', () => {
    // 前导零不改变端口，单独验证长度边界，不触发域名长度限制。
    const prefix = 'https://api.example.org:';
    const rule = prefix + '443'.padStart(1000 - prefix.length, '0');
    const rules = Array.from({ length: 99 }, (_, i) => `https://api${i}.example.org`);
    rules.push(rule);
    const save = () =>
      parseAdminDomainOverrides({ domain: 'security', overrides: { internalIpAllowlist: rules } });
    const checker = createInternalAddressChecker({
      checkInternalIp: () => true,
      internalIpAllowlist: () => rules
    });
    const target = new URL('https://api.example.org');
    expect(save()).toEqual({ internalIpAllowlist: rules });
    expect(checker.isAllowlistedOrigin(target)).toBe(true);
    rules.push('https://extra.example.org');
    expect(save).toThrow(ZodError);
    expect(checker.isAllowlistedOrigin(target)).toBe(false);
    rules.pop();
    rules[0] = prefix + '0' + rule.slice(prefix.length);
    expect(save).toThrow(ZodError);
    expect(checker.isAllowlistedOrigin(target)).toBe(false);
    rules[0] = 'https://other.example.org';
    expect(checker.isAllowlistedOrigin(target)).toBe(true);
    rules[99] = 'https://replaced.example.org';
    expect(checker.isAllowlistedOrigin(target)).toBe(false);
  });

  it('请求和建连按同一个来源判断，名单修改对下次判断生效', async () => {
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['10.20.30.40']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue(['fd00::1']);
    let rules = ['https://*.apps.example.org:8443', 'https://api.example.org:443'];
    const checker = createInternalAddressChecker({
      checkInternalIp: () => true,
      internalIpAllowlist: () => rules
    });
    const target = new URL('https://A.apps.example.org:8443/query');
    expect(await checker.isInternalAddress(target.href)).toBe(false);
    expect(checker.isInternalResolvedIP('10.20.30.40', target)).toBe(false);
    expect(checker.isInternalResolvedIP('10.20.30.40')).toBe(true);
    expect(await checker.isInternalAddress('https://api.example.org/data')).toBe(false);
    for (const url of [
      'https://apps.example.org:8443',
      'https://a.b.apps.example.org:8443',
      'https://a.apps.example.org',
      'http://a.apps.example.org:8443',
      'https://10.20.30.40:8443'
    ])
      expect(await checker.isInternalAddress(url), url).toBe(true);
    rules = [];
    expect(checker.isInternalResolvedIP('10.20.30.40', target)).toBe(true);
    expect(await checker.isInternalAddress('https://8.8.8.8')).toBe(false);
  });

  it('只豁免普通私网，禁用地址和保留地址优先，坏配置不放行', async () => {
    const rules = [
      'http://10.0.0.1',
      'https://[fd00::1]',
      'http://127.0.0.1',
      'http://169.254.169.254',
      'https://[fd00:ec2::254]',
      'http://0.0.0.0',
      'http://224.0.0.1'
    ];
    const checker = createInternalAddressChecker({
      checkInternalIp: () => true,
      internalIpAllowlist: () => rules
    });
    for (const [index, url] of rules.entries())
      expect(await checker.isInternalAddress(url), url).toBe(index >= 2);
    rules.push('invalid');
    expect(await checker.isInternalAddress('http://10.0.0.1')).toBe(true);
  });
});
