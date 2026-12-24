import { S3PrivateBucket } from '../../buckets/private';
import {
  type AddRawTextBufferParams,
  AddRawTextBufferParamsSchema,
  type GetRawTextBufferParams
} from './type';
import { addMinutes } from 'date-fns';
import { getFileS3Key } from '../../utils';
import { decodeS3Filename } from '../../filename';
import { parseRawTextCache, serializeRawTextCache } from './envelope';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

/** 按 UTF-16 切片流式产出文本，避免为缓存上传复制整份 UTF-8 Buffer。 */
const createTextReadable = (text: string): Readable => {
  const chunkSize = 256 * 1024;
  let offset = 0;

  return new Readable({
    read() {
      if (offset >= text.length) {
        this.push(null);
        return;
      }
      let end = Math.min(text.length, offset + chunkSize);
      if (end < text.length) {
        // 避免把代理对拆到两个分片，否则两次 UTF-8 编码都会变成替换字符。
        const code = text.charCodeAt(end);
        const previousCode = text.charCodeAt(end - 1);
        if (
          code >= 0xdc00 &&
          code <= 0xdfff &&
          previousCode >= 0xd800 &&
          previousCode <= 0xdbff
        ) {
          end--;
        }
      }
      const slice = text.slice(offset, end);
      offset = end;
      this.push(Buffer.from(slice, 'utf8'));
    }
  });
};

export class S3RawTextSource extends S3PrivateBucket {
  constructor() {
    super();
  }

  // 获取文件元数据
  async getFilename(key: string) {
    const metadataResponse = await this.client.getObjectMetadata({ key });
    if (!metadataResponse) return '';

    return decodeS3Filename(metadataResponse.metadata.originFilename);
  }

  async addRawTextBuffer(params: AddRawTextBufferParams) {
    const { sourceId, sourceName, text, customPdfParse, sangforFileParseConfig, pageBoundaries } =
      AddRawTextBufferParamsSchema.parse(params);

    // 因为 Key 唯一对应一个 Object 所以不需要根据文件内容计算 Hash 直接用 Key 计算 Hash 就行了
    const hash = createHash('md5').update(sourceId).digest('hex');
    // 新版读写统一使用 V2 优先键（-pb）：有无页界都写「信封」，无页界也显式编码（覆盖旧 -pb 即可生效，
    // 不依赖异步删除/对象存储生命周期）。旧纯文本 key 仅保留读兼容，过期由 TTL 回收。
    const key = getFileS3Key.rawText({
      hash,
      customPdfParse,
      sangforFileParseConfig,
      withPageBoundaries: true
    });
    // page_boundaries 与正文一起放对象体（带 framing 的信封 JSON），不能写对象头：S3 用户元数据
    // 上限 2KB，长文档（数百页）的边界数组会超限导致整个缓存写入失败。
    const payload = serializeRawTextCache(text, pageBoundaries);
    await this.uploadStreamWithMultipart({
      key,
      body: createTextReadable(payload),
      contentType: 'text/plain',
      filename: sourceName,
      expiredTime: addMinutes(new Date(), 20)
    });

    return key;
  }

  async getRawTextBuffer(params: GetRawTextBufferParams) {
    const { customPdfParse, sangforFileParseConfig, sourceId } = params;

    const hash = createHash('md5').update(sourceId).digest('hex');
    const baseKey = getFileS3Key.rawText({ hash, customPdfParse, sangforFileParseConfig });
    const pageKey = getFileS3Key.rawText({
      hash,
      customPdfParse,
      sangforFileParseConfig,
      withPageBoundaries: true
    });

    // 先读带页码的 V2 key（信封），没有再回退旧纯文本 key（兼容旧版本写入）；两次 HEAD 并行。
    const [hasPageKey, hasBaseKey] = await Promise.all([
      this.isObjectExists(pageKey),
      this.isObjectExists(baseKey)
    ]);
    if (!hasPageKey && !hasBaseKey) return null;
    const key = hasPageKey ? pageKey : baseKey;

    const [downloadResponse, fileMetadata] = await Promise.all([
      this.client.downloadObject({ key }),
      this.getFileMetadata(key)
    ]);

    const decoder = new StringDecoder('utf8');
    const textChunks: string[] = [];
    for await (const chunk of downloadResponse.body) {
      if (typeof chunk === 'string') {
        const pending = decoder.end();
        if (pending) textChunks.push(pending);
        if (chunk) textChunks.push(chunk);
        continue;
      }
      const decoded = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (decoded) textChunks.push(decoded);
    }
    const tail = decoder.end();
    if (tail) textChunks.push(tail);

    let raw = '';
    for (const chunk of textChunks) raw += chunk;
    textChunks.length = 0;

    // V2 key 是新版唯一写入键，内容恒为信封 JSON（正文 + 可选 pageBoundaries）；
    // 旧 base key 是旧版写入的纯文本，仅作兼容回读。
    // 前缀命中但信封损坏（undefined）不能把信封串当正文，按缓存 miss 返回 null 触发重解析。
    const parsedCache = parseRawTextCache(raw);
    if (parsedCache === undefined) return null;
    if (parsedCache) {
      return {
        ...parsedCache,
        filename: fileMetadata?.filename || ''
      };
    }
    // V2 key 里读到的不是信封 = 缓存损坏，按 miss 处理（不能当正文）。
    if (hasPageKey) return null;

    return {
      text: raw,
      filename: fileMetadata?.filename || ''
    };
  }
}

export function getS3RawTextSource() {
  if (global.rawTextBucket) {
    return global.rawTextBucket;
  }
  global.rawTextBucket = new S3RawTextSource();
  return global.rawTextBucket;
}
