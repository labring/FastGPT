import z from 'zod';

// 使用控制字符包裹缓存信封，避免普通正文仅因开头恰好是旧版 JSON 结构而被误解包。
export const RAW_TEXT_CACHE_ENVELOPE_PREFIX = '\u0000FGPT_RAW_TEXT_CACHE_V2\u0000';

const RawTextCacheEnvelopeSchema = z.object({
  __fgRawTextCache: z.literal(2),
  text: z.string(),
  pageBoundaries: z.array(z.number().int().nonnegative()).optional()
});

/**
 * 写 rawText 缓存信封。无页界时也走同一信封（显式编码「无页界」状态），
 * 写端统一覆盖同一个优先键（-pb），不依赖删除旧对象。
 */
export const serializeRawTextCache = (text: string, pageBoundaries?: number[]) =>
  `${RAW_TEXT_CACHE_ENVELOPE_PREFIX}${JSON.stringify({
    __fgRawTextCache: 2,
    text,
    ...(pageBoundaries?.length ? { pageBoundaries } : {})
  })}`;

/**
 * 解包 rawText 缓存。
 * - 返回 null：不是信封（旧版纯文本缓存），正文原样使用；
 * - 返回 undefined：前缀命中但信封损坏/不合法 —— 不能把信封串当正文，调用方应按缓存 miss 处理；
 * - 返回对象：新版信封（正文 + 可选 pageBoundaries）。
 */
export const parseRawTextCache = (
  raw: string
): { text: string; pageBoundaries?: number[] } | null | undefined => {
  if (!raw.startsWith(RAW_TEXT_CACHE_ENVELOPE_PREFIX)) return null;

  try {
    const result = RawTextCacheEnvelopeSchema.safeParse(
      JSON.parse(raw.slice(RAW_TEXT_CACHE_ENVELOPE_PREFIX.length))
    );
    if (!result.success) return undefined;
    return {
      text: result.data.text,
      ...(result.data.pageBoundaries?.length ? { pageBoundaries: result.data.pageBoundaries } : {})
    };
  } catch {
    return undefined;
  }
};
