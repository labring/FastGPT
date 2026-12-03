import { DOMParser } from '@xmldom/xmldom';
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
const PACKAGE_RELATIONSHIPS_PATH = '_rels/.rels';
const MAMMOTH_STYLE_MAP_PATH = 'mammoth/style-map';
const PACKAGE_RELATIONSHIPS_NAMESPACE =
  'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_DOCUMENT_RELATIONSHIP_PREFIX =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const RELATED_XML_PART_NAMES = [
  'comments',
  'endnotes',
  'footnotes',
  'numbering',
  'styles'
] as const;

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

const splitZipPath = (filePath: string) => {
  const lastIndex = filePath.lastIndexOf('/');
  if (lastIndex === -1) {
    return { dirname: '', basename: filePath };
  }
  return {
    dirname: filePath.slice(0, lastIndex),
    basename: filePath.slice(lastIndex + 1)
  };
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

const getRelationshipsFilename = (filePath: string) => {
  const { dirname, basename } = splitZipPath(filePath);
  return joinZipPath([dirname, '_rels', `${basename}.rels`]);
};

const isElementNode = (node: Node): node is Element =>
  node.nodeType === 1 && 'getAttribute' in node;

/** 解析 OOXML `.rels` 文件，按 Relationship Type 收集 Target 列表。 */
const parseRelationshipsTargetsByType = (xmlText: string) => {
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

  const targetsByType = new Map<string, string[]>();
  for (const child of Array.from(root.childNodes)) {
    if (!isElementNode(child)) continue;
    if (
      child.localName !== 'Relationship' ||
      child.namespaceURI !== PACKAGE_RELATIONSHIPS_NAMESPACE
    ) {
      continue;
    }
    const type = child.getAttribute('Type');
    const target = child.getAttribute('Target');
    if (!type || !target) continue;

    const existing = targetsByType.get(type);
    if (existing) {
      existing.push(target);
    } else {
      targetsByType.set(type, [target]);
    }
  }

  return targetsByType;
};

const resolveDocxPartPath = ({
  targetsByType,
  relationshipType,
  basePath,
  fallbackPath,
  hasEntry
}: {
  targetsByType: Map<string, string[]>;
  relationshipType: string;
  basePath: string;
  fallbackPath: string;
  hasEntry: (path: string) => boolean;
}) => {
  const targets = targetsByType.get(relationshipType) ?? [];
  for (const target of targets) {
    const normalized = stripLeadingSlash(joinZipPath([basePath, target]));
    if (hasEntry(normalized)) {
      return normalized;
    }
  }
  return fallbackPath;
};

/**
 * 在 mammoth 整包解压与构建 xmldom 之前，通过流式扫描校验 DOCX 的条目数、总解压字节与 XML 总量。
 * 拒绝非普通 ZIP 条目，并按 Mammoth 的 OOXML 关系解析逻辑把非 `.xml` 后缀的主文档及关联部件一并纳入 XML 预算。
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
        throw new Error('DOCX archive does not contain any files');
      }

      const decodeRels = (relsPath: string) => {
        const relsBuf = relsBuffers.get(relsPath);
        if (!relsBuf) return new Map<string, string[]>();
        return parseRelationshipsTargetsByType(new TextDecoder('utf-8').decode(relsBuf));
      };

      const hasEntry = (filePath: string) => entryByteSizes.has(filePath);
      const packageRels = decodeRels(PACKAGE_RELATIONSHIPS_PATH);
      const mainDocumentPath = resolveDocxPartPath({
        targetsByType: packageRels,
        relationshipType: `${OFFICE_DOCUMENT_RELATIONSHIP_PREFIX}officeDocument`,
        basePath: '',
        fallbackPath: 'word/document.xml',
        hasEntry
      });
      const mainDocumentDir = splitZipPath(mainDocumentPath).dirname;
      const mainDocumentRels = decodeRels(getRelationshipsFilename(mainDocumentPath));

      const resolvedPartPaths = new Set<string>([
        mainDocumentPath,
        ...RELATED_XML_PART_NAMES.map((partName) =>
          resolveDocxPartPath({
            targetsByType: mainDocumentRels,
            relationshipType: `${OFFICE_DOCUMENT_RELATIONSHIP_PREFIX}${partName}`,
            basePath: mainDocumentDir,
            fallbackPath: `word/${partName}.xml`,
            hasEntry
          })
        )
      ]);

      for (const partPath of resolvedPartPaths) {
        if (isStaticDocxXmlPath(partPath)) continue;
        const partBytes = entryByteSizes.get(partPath) ?? 0;
        if (partBytes > limits.maxXmlBytes - xmlBytes) {
          throw new UserError(CommonErrEnum.officeConversionFailed);
        }
        xmlBytes += partBytes;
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
