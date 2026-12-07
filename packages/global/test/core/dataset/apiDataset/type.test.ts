import { describe, expect, it } from 'vitest';
import { APIFileItemSchema } from '@fastgpt/global/core/dataset/apiDataset/type';
import { toValidApiFileDate } from '@fastgpt/global/core/dataset/apiDataset/utils';

const item = (updateTime: unknown, createTime: unknown = undefined) => ({
  id: 'file',
  rawId: 'file',
  name: 'File',
  type: 'file' as const,
  updateTime,
  createTime
});

describe('APIFileItemSchema 远端时间', () => {
  it.each([null, '', true, false, 'abc', 1.5, {}, []])('非法时间 %j 归一为未提供', (value) => {
    const parsed = APIFileItemSchema.parse(item(value, value));
    expect(parsed.updateTime).toBeUndefined();
    expect(parsed.createTime).toBeUndefined();
  });

  it.each([
    new Date('2024-11-26T03:05:24.759Z'),
    '2024-11-26T03:05:24.759Z',
    '2024-11-26',
    '2024-11-26T03:05:24+08:00',
    1732587000000
  ])('合法时间 %j 归一为 Date', (value) => {
    const parsed = APIFileItemSchema.parse(item(value, value));
    expect(parsed.updateTime).toEqual(toValidApiFileDate(value));
    expect(parsed.createTime).toEqual(toValidApiFileDate(value));
  });

  it('字段缺失保持缺失', () => {
    const parsed = APIFileItemSchema.parse({
      id: 'file',
      rawId: 'file',
      name: 'File',
      type: 'file'
    });
    expect(parsed.updateTime).toBeUndefined();
    expect(parsed.createTime).toBeUndefined();
  });
});
