import { describe, expect, it } from 'vitest';
import {
  parseRawTextCache,
  RAW_TEXT_CACHE_ENVELOPE_PREFIX,
  serializeRawTextCache
} from '../../../../../service/common/s3/sources/rawText/envelope';

describe('parseRawTextCache', () => {
  it('只解包带明确 framing 的版本 2 缓存 envelope', () => {
    expect(parseRawTextCache(serializeRawTextCache('正文', [0, 12]))).toEqual({
      text: '正文',
      pageBoundaries: [0, 12]
    });

    const legacyLikeText = JSON.stringify({
      __fgRawTextCache: 2,
      text: '完整正文',
      pageBoundaries: [0, 12]
    });
    expect(parseRawTextCache(legacyLikeText)).toBeNull();
  });

  it('前缀命中但结构不合法 → undefined（缓存 miss，不能把信封串当正文）', () => {
    const raw = `${RAW_TEXT_CACHE_ENVELOPE_PREFIX}{"__fgRawTextCache":"正文的一部分"}`;
    expect(parseRawTextCache(raw)).toBeUndefined();
  });

  it('非法页码边界 → undefined（缓存 miss）', () => {
    const raw = `${RAW_TEXT_CACHE_ENVELOPE_PREFIX}${JSON.stringify({
      __fgRawTextCache: 2,
      text: '正文',
      pageBoundaries: [0, 1.5]
    })}`;
    expect(parseRawTextCache(raw)).toBeUndefined();
  });
});
