import mammoth, { images } from 'mammoth';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserError } from '@fastgpt/global/common/error/utils';
import { type ReadRawTextByBuffer, type ReadFileResponse, type UploadFileHandler } from '../type';
import { html2md } from '../../htmlStr2Md/utils';
import { getWorkerLogger } from '../../utils/logger';
import { resolveMimeExtension } from '../../../common/s3/utils/mime';
import { estimateFileParseMemoryBytes } from '../../fileParseResource';
import { preflightZipArchive } from './zipPreflight';

const DOCX_MAX_ZIP_ENTRIES = 10_000;
const DOCX_MAX_XML_BYTES = 64 * 1024 * 1024;

export type DocxPreflightLimits = {
  maxEntries: number;
  maxUncompressedBytes: number;
  maxXmlBytes: number;
};

/**
 * 复用调度器内存估算约束 DOCX 解压总量，并对 XML/RELS 单独封顶以控制 DOM 堆放大。
 */
export const getDocxParseLimits = (fileSizeBytes: number): DocxPreflightLimits => {
  const maxUncompressedBytes = estimateFileParseMemoryBytes({
    extension: 'docx',
    fileSizeBytes
  });

  return {
    maxEntries: DOCX_MAX_ZIP_ENTRIES,
    maxUncompressedBytes,
    maxXmlBytes: Math.min(maxUncompressedBytes, DOCX_MAX_XML_BYTES)
  };
};

/**
 * 在 mammoth 整包解压与构建 xmldom 之前，通过流式扫描校验 DOCX 的条目数、总解压字节与 XML 总量。
 */
export const preflightDocx = async ({
  buffer,
  limits
}: {
  buffer: Buffer;
  limits: DocxPreflightLimits;
}) => {
  let xmlBytes = 0;

  return preflightZipArchive({
    buffer,
    maxEntries: limits.maxEntries,
    maxUncompressedBytes: limits.maxUncompressedBytes,
    createEntryError: () => new UserError(CommonErrEnum.officeConversionFailed),
    createEntryInspector: (entry) => {
      if (!/\.(xml|rels)$/i.test(entry.fileName)) return undefined;

      if (entry.uncompressedSize > limits.maxXmlBytes - xmlBytes) {
        throw new UserError(CommonErrEnum.officeConversionFailed);
      }

      return {
        write: (chunk) => {
          if (chunk.length > limits.maxXmlBytes - xmlBytes) {
            throw new UserError(CommonErrEnum.officeConversionFailed);
          }
          xmlBytes += chunk.length;
        },
        finish: () => {}
      };
    },
    onComplete: ({ regularFileCount }) => {
      if (regularFileCount === 0) {
        throw new Error('DOCX archive does not contain any files');
      }
    }
  });
};

/**
 * read docx to markdown
 */
export const readDocsFile = async (
  { buffer }: ReadRawTextByBuffer,
  options: {
    uploadFile?: UploadFileHandler;
  } = {}
): Promise<ReadFileResponse> => {
  const logger = getWorkerLogger();
  try {
    await preflightDocx({
      buffer,
      limits: getDocxParseLimits(buffer.length)
    });
  } catch (error) {
    if (error instanceof UserError) {
      logger.warn('DOCX preflight rejected oversized archive', { error });
      throw error;
    }
    logger.error('Failed to parse docx file', { error });
    return Promise.reject('Can not read doc file, please convert to PDF');
  }

  try {
    const { value: html } = await mammoth.convertToHtml(
      {
        buffer
      },
      {
        ignoreEmptyParagraphs: false,
        convertImage: images.imgElement(async (image) => {
          const mime = image.contentType;
          const name = `${crypto.randomUUID()}${resolveMimeExtension(mime)}`;

          if (!options.uploadFile) {
            logger.warn('Missing image upload handler when parsing docx image', { name, mime });
            throw new Error('Missing imageKeyOptions.prefix for parsed document image upload');
          }

          const imageBuffer = await image.read();
          const imageArrayBuffer = new Uint8Array(imageBuffer.byteLength);
          imageArrayBuffer.set(imageBuffer);
          const { key } = await options
            .uploadFile({
              name,
              mime,
              buffer: imageArrayBuffer.buffer
            })
            .catch((error) => {
              logger.warn('Failed to upload docx image from worker', { name, mime, error });
              throw error;
            });

          return {
            src: key
          };
        })
      }
    );

    const { rawText } = await html2md(html);

    return {
      rawText
    };
  } catch (error) {
    logger.error('Failed to parse docx file', { error });
    return Promise.reject('Can not read doc file, please convert to PDF');
  }
};
