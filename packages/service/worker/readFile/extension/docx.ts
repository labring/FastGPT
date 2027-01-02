import { DOMParser } from '@xmldom/xmldom';
import mammoth, { images } from 'mammoth';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserError } from '@fastgpt/global/common/error/utils';
import { type ReadRawTextByBuffer, type ReadFileResponse, type UploadFileHandler } from '../type';
import { html2md } from '../../htmlStr2Md/utils';
import { toTransferableArrayBuffer } from '../../utils/base64ImageUpload';
import { getWorkerLogger } from '../../utils/logger';
import { resolveMimeExtension } from '../../../common/s3/utils/mime';
import { estimateFileParseMemoryBytes } from '../../fileParseResource';
import { preflightZipArchive } from './zipPreflight';

const DOCX_MAX_ZIP_ENTRIES = 10_000;
const DOCX_MAX_XML_BYTES = 64 * 1024 * 1024;
const DOCX_IMAGE_UPLOAD_CONCURRENCY = 3;
const DOCX_IMAGE_UPLOAD_WINDOW_BYTES = 8 * 1024 * 1024;
const PACKAGE_RELATIONSHIPS_PATH = '_rels/.rels';
const MAMMOTH_STYLE_MAP_PATH = 'mammoth/style-map';
const PACKAGE_RELATIONSHIPS_NAMESPACE =
  'http://schemas.openxmlformats.org/package/2006/relationships';
const XML_PART_RELATIONSHIP_TYPES = new Set(
  ['officeDocument', 'comments', 'endnotes', 'footnotes', 'numbering', 'styles'].flatMap(
    (partName) => [
      `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${partName}`,
      `http://purl.oclc.org/ooxml/officeDocument/relationships/${partName}`
    ]
  )
);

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

const isStaticDocxXmlPath = (fileName: string) =>
  /\.(xml|rels)$/i.test(fileName) || fileName === MAMMOTH_STYLE_MAP_PATH;

const isDocxRelationshipsPath = (fileName: string) =>
  fileName === PACKAGE_RELATIONSHIPS_PATH || /(?:^|\/)_rels\/[^/]+\.rels$/.test(fileName);

const getRelsOwnerDir = (relsPath: string) => {
  const marker = '/_rels/';
  const index = relsPath.lastIndexOf(marker);
  return index === -1 ? '' : relsPath.slice(0, index);
};

// 与 mammoth/lib/zipfile.js 保持一致的路径拼接语义，确保预检定位到的部件路径与下游读取完全一致。
const joinZipPath = (parts: string[]) => {
  const relevantParts: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('/')) {
      relevantParts.length = 0;
      relevantParts.push(part);
    } else {
      relevantParts.push(part);
    }
  }
  return relevantParts.join('/');
};

const stripLeadingSlash = (value: string) => (value.startsWith('/') ? value.slice(1) : value);

/** OPC 的 XML 部件使用 UTF-8 或带 BOM 的 UTF-16（ECMA-376 Part 2 M1.17），按各自 BOM 解码。 */
const decodeXmlBuffer = (data: Buffer) => {
  const encoding = (() => {
    if (data[0] === 0xff && data[1] === 0xfe) return 'utf-16le';
    if (data[0] === 0xfe && data[1] === 0xff) return 'utf-16be';
    return 'utf-8';
  })();
  return new TextDecoder(encoding, { fatal: true }).decode(data);
};

/**
 * 收集 `.rels` 任意嵌套层级下（含 mc:AlternateContent/mc:Fallback）指向 XML 部件的全部 Target。
 * 取所有匹配关系目标的超集纳入 XML 预算，避免复制下游标记兼容展开与回退选择逻辑。
 */
const extractXmlPartRelationshipTargets = (xmlText: string) => {
  const parser = new DOMParser({
    errorHandler: {
      warning: () => {},
      error: (message: string) => {
        throw new Error(message);
      },
      fatalError: (message: string) => {
        throw new Error(message);
      }
    }
  });
  const doc = parser.parseFromString(xmlText, 'text/xml');
  const root = doc.documentElement;
  if (!root || root.tagName === 'parsererror') {
    throw new Error('Invalid DOCX relationships XML');
  }

  const targets: string[] = [];
  const relationships = Array.from(
    doc.getElementsByTagNameNS(PACKAGE_RELATIONSHIPS_NAMESPACE, 'Relationship')
  );
  for (const relationship of relationships) {
    const type = relationship.getAttribute('Type');
    const target = relationship.getAttribute('Target');
    if (!type || !target || !XML_PART_RELATIONSHIP_TYPES.has(type)) continue;
    targets.push(target);
  }

  return targets;
};

/**
 * 在 mammoth 整包解压与构建 xmldom 之前，通过流式扫描校验 DOCX 的条目数、总解压字节与 XML 总量。
 * 拒绝非普通 ZIP 条目，并将所有 `.rels`（含标记兼容层）引用到的非 `.xml` 后缀 XML 部件纳入 XML 预算。
 */
export const preflightDocx = async ({
  buffer,
  limits
}: {
  buffer: Buffer;
  limits: DocxPreflightLimits;
}) => {
  let xmlBytes = 0;
  const entryByteSizes = new Map<string, number>();
  const relsBuffers = new Map<string, Buffer>();

  return preflightZipArchive({
    buffer,
    maxEntries: limits.maxEntries,
    maxUncompressedBytes: limits.maxUncompressedBytes,
    nonRegularEntryPolicy: 'reject',
    createEntryError: () => new UserError(CommonErrEnum.officeConversionFailed),
    createEntryInspector: (entry) => {
      const isStaticXml = isStaticDocxXmlPath(entry.fileName);
      const shouldCaptureRels = isDocxRelationshipsPath(entry.fileName);

      if (isStaticXml && entry.uncompressedSize > limits.maxXmlBytes - xmlBytes) {
        throw new UserError(CommonErrEnum.officeConversionFailed);
      }

      let entryBytes = 0;
      const relsChunks: Buffer[] = [];

      return {
        write: (chunk) => {
          entryBytes += chunk.length;
          if (isStaticXml) {
            if (chunk.length > limits.maxXmlBytes - xmlBytes) {
              throw new UserError(CommonErrEnum.officeConversionFailed);
            }
            xmlBytes += chunk.length;
          }
          if (shouldCaptureRels) {
            relsChunks.push(chunk);
          }
        },
        finish: () => {
          // 同名重复条目累计全部字节，确保总预算与后续按部件核算不会漏算。
          entryByteSizes.set(
            entry.fileName,
            (entryByteSizes.get(entry.fileName) ?? 0) + entryBytes
          );
          if (shouldCaptureRels) {
            // 与 JSZip 行为一致：同名条目以最后一次出现为准解析关系目标。
            relsBuffers.set(entry.fileName, Buffer.concat(relsChunks, entryBytes));
          }
        }
      };
    },
    onComplete: ({ regularFileCount }) => {
      if (regularFileCount === 0) {
        throw new UserError(CommonErrEnum.invalidParseFile, undefined, {
          cause: new Error('DOCX archive does not contain any files')
        });
      }

      const countedDynamicXmlPaths = new Set<string>();
      for (const [relsPath, relsBuf] of relsBuffers) {
        const ownerDir = getRelsOwnerDir(relsPath);
        const targets = (() => {
          try {
            return extractXmlPartRelationshipTargets(decodeXmlBuffer(relsBuf));
          } catch (error) {
            throw new UserError(CommonErrEnum.invalidParseFile, undefined, { cause: error });
          }
        })();

        for (const target of targets) {
          const partPath = stripLeadingSlash(joinZipPath([ownerDir, target]));
          if (isStaticDocxXmlPath(partPath) || countedDynamicXmlPaths.has(partPath)) continue;

          const partBytes = entryByteSizes.get(partPath);
          if (partBytes === undefined) continue;

          countedDynamicXmlPaths.add(partPath);
          if (partBytes > limits.maxXmlBytes - xmlBytes) {
            throw new UserError(CommonErrEnum.officeConversionFailed);
          }
          xmlBytes += partBytes;
        }
      }
    }
  });
};

/** 通过预检后将 DOCX 转成 Markdown，图片上传完成后按文档顺序还原引用。 */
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
      logger.warn('DOCX preflight rejected archive', { error });
      throw error;
    }
    logger.error('Failed to parse docx file', { error });
    return Promise.reject('Can not read doc file, please convert to PDF');
  }

  try {
    // Mammoth 逐张等待 convertImage。先返回本次生成的临时文件名，上传与后续读图重叠。
    const pending = new Set<Promise<void>>();
    const imageKeys = new Map<string, string | undefined>();
    let pendingBytes = 0;
    const { value: html } = await mammoth
      .convertToHtml(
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

            // 先等空位再解压。Mammoth 读完才知道实际字节数，单张超过窗口时允许独占上传。
            while (
              pending.size >= DOCX_IMAGE_UPLOAD_CONCURRENCY ||
              pendingBytes >= DOCX_IMAGE_UPLOAD_WINDOW_BYTES
            ) {
              await Promise.race(pending);
            }
            const imageBuffer = await image.read();
            const size = imageBuffer.byteLength;
            while (pending.size && pendingBytes + size > DOCX_IMAGE_UPLOAD_WINDOW_BYTES) {
              await Promise.race(pending);
            }

            const upload = options
              .uploadFile({ name, mime, buffer: toTransferableArrayBuffer(imageBuffer) })
              .then(({ key }) => {
                imageKeys.set(name, key);
              })
              .catch((error) => {
                logger.warn('Failed to upload docx image from worker', { name, mime, error });
                imageKeys.set(name, undefined);
              })
              .finally(() => {
                pendingBytes -= size;
                pending.delete(upload);
              });
            pendingBytes += size;
            pending.add(upload);
            return { src: name };
          })
        }
      )
      .finally(() => Promise.all(pending));

    // 只处理 Mammoth 输出中本次生成的图片。沿用其单图失败时跳过节点的行为，保留 alt 和正文。
    const resolvedHtml =
      imageKeys.size === 0
        ? html
        : html.replace(/<img\b[^<>]*>/g, (tag) => {
            const name = tag.match(/ src="([^"]+)"/)?.[1];
            if (!name || !imageKeys.has(name)) return tag;
            const key = imageKeys.get(name);
            if (key === undefined) return '';
            const escaped = key
              .replace(/&/g, '&amp;')
              .replace(/"/g, '&quot;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;');
            return tag.replace(` src="${name}"`, () => ` src="${escaped}"`);
          });
    const { rawText } = await html2md(resolvedHtml);

    return {
      rawText
    };
  } catch (error) {
    logger.error('Failed to parse docx file', { error });
    return Promise.reject('Can not read doc file, please convert to PDF');
  }
};
