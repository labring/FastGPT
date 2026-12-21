import iconv from 'iconv-lite';
import { type ReadRawTextByBuffer, type ReadFileResponse, type UploadFileHandler } from '../type';
import { parseMarkdownBase64Images } from '@fastgpt/global/common/string/markdown';
import { uploadBase64Image } from '../../utils/base64ImageUpload';

const hasNonAsciiByte = (buffer: Buffer) => {
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] > 0x7f) return true;
  }
  return false;
};

const rawEncodingList = [
  'ascii',
  'utf8',
  'utf-8',
  'utf16le',
  'utf-16le',
  'ucs2',
  'ucs-2',
  'base64',
  'base64url',
  'latin1',
  'binary',
  'hex'
];

/** 仅完成字节到字符串的解码，便于调用方在图片处理前释放原始 Buffer。 */
const decodeRawTextBuffer = ({ buffer, encoding }: ReadRawTextByBuffer) => {
  const content = (() => {
    try {
      const normalizedEncoding = encoding?.toLowerCase?.() || '';

      if (rawEncodingList.includes(normalizedEncoding)) {
        // `ascii` 只适用于 0x00~0x7F 字节，若含非 ASCII 字节则优先按 utf-8 解码，避免中文乱码
        if (normalizedEncoding === 'ascii' && hasNonAsciiByte(buffer)) {
          return buffer.toString('utf-8');
        }

        return buffer.toString(normalizedEncoding as BufferEncoding);
      }

      if (normalizedEncoding) {
        return iconv.decode(buffer, normalizedEncoding);
      }

      return buffer.toString('utf-8');
    } catch {
      return buffer.toString('utf-8');
    }
  })();

  return content;
};

/** 解码并消费原始 Buffer，图片/Markdown 解析期间不再持有输入 Buffer。 */
const consumeRawTextBuffer = (params: ReadRawTextByBuffer) => {
  const content = decodeRawTextBuffer(params);
  const releasable: { buffer?: Buffer } = params;
  releasable.buffer = undefined;
  return content;
};

/** 对已解码文本执行图片转存与 Markdown 清理。 */
const parseRawTextContent = async (
  content: string,
  options: {
    uploadFile?: UploadFileHandler;
  } = {}
): Promise<ReadFileResponse> => {
  const rawText = await parseMarkdownBase64Images(content, {
    controller: (image) => {
      if (image.type !== 'base64') return Promise.resolve({ key: '' });

      return uploadBase64Image({
        mime: image.mime,
        base64: image.base64,
        uploadFile: options.uploadFile
      });
    }
  });

  return {
    rawText
  };
};

// 加载源文件内容
export const readFileRawText = (
  params: ReadRawTextByBuffer,
  options: {
    uploadFile?: UploadFileHandler;
  } = {}
): Promise<ReadFileResponse> => {
  const content = consumeRawTextBuffer(params);
  return parseRawTextContent(content, options);
};
