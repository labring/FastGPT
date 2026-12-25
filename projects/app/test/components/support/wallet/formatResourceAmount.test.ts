import { describe, expect, it } from 'vitest';
import {
  formatIndexCount,
  formatPointAmount
} from '@/components/support/wallet/formatResourceAmount';

describe('积分与索引数量', () => {
  it('知识库索引即使超过万或亿也保留完整条数', () => {
    expect(formatIndexCount(0)).toBe('0');
    expect(formatIndexCount(123456)).toBe('123,456');
    expect(formatIndexCount(200000000)).toBe('200,000,000');
  });
  it.each([
    [0, 'zh-CN', '0'],
    [0.001, 'en', '< 0.01'],
    [9999, 'zh-CN', '9999'],
    [10000, 'zh-Hant', '1.00 萬'],
    [99995000, 'zh-CN', '9999.50 万'],
    [99999950, 'zh-CN', '1.00 亿'],
    [200000000, 'zh-CN', '2.00 亿'],
    [999, 'en', '999'],
    [1000, 'en', '1.00k'],
    [123456, 'en', '123.46k'],
    [999995, 'en', '1.00M'],
    [1000000, 'en', '1.00M']
  ] as const)('使用 %s 和 %s 显示 %s', (value, language, short) => {
    expect(formatPointAmount(value, language).short).toBe(short);
  });
  it('完整值保留小数和千分位', () => {
    expect(formatPointAmount(1515935.25, 'zh-CN')).toEqual({
      full: '1,515,935.25',
      short: '151.59 万'
    });
    expect(formatPointAmount(1515935.25, 'en')).toEqual({
      full: '1,515,935.25',
      short: '1.52M'
    });
  });
});
