import { S3PrivateBucket } from '../../buckets/private';
import {
  type AddRawTextBufferParams,
  AddRawTextBufferParamsSchema,
  type GetRawTextBufferParams
} from './type';
import { addMinutes } from 'date-fns';
import { getFileS3Key } from '../../utils';
import { decodeS3Filename } from '../../filename';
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
    const { sourceId, sourceName, text, customPdfParse, sangforFileParseConfig } =
      AddRawTextBufferParamsSchema.parse(params);

    // 因为 Key 唯一对应一个 Object 所以不需要根据文件内容计算 Hash 直接用 Key 计算 Hash 就行了
    const hash = createHash('md5').update(sourceId).digest('hex');
    const key = getFileS3Key.rawText({ hash, customPdfParse, sangforFileParseConfig });
    await this.uploadStreamWithMultipart({
      key,
      body: createTextReadable(text),
      contentType: 'text/plain',
      filename: sourceName,
      expiredTime: addMinutes(new Date(), 20)
    });

    return key;
  }

  async getRawTextBuffer(params: GetRawTextBufferParams) {
    const { customPdfParse, sangforFileParseConfig, sourceId } = params;

    const hash = createHash('md5').update(sourceId).digest('hex');
    const key = getFileS3Key.rawText({ hash, customPdfParse, sangforFileParseConfig });

    if (!(await this.isObjectExists(key))) return null;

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

    let text = '';
    for (const chunk of textChunks) text += chunk;
    textChunks.length = 0;
    return {
      text,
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
