import TurndownService from 'turndown';
import { convertSimpleTable } from './simpleTable';
import { convertWithTables } from './table';
import { simpleMarkdownText } from '@fastgpt/global/common/string/markdown';
import { getWorkerLogger } from '../utils/logger';
import { workerEnv } from '../env';
import { gfm } from 'joplin-turndown-plugin-gfm';
import { uploadBase64Image } from '../utils/base64ImageUpload';
import { type UploadFileHandler } from '../readFile/type';
import { batchRun } from '@fastgpt/global/common/system/utils';

const MAX_HTML_SIZE = workerEnv.MAX_HTML_TRANSFORM_CHARS;
const logger = getWorkerLogger();
const htmlBase64UploadConcurrency = 5;

const htmlBase64SrcRegex = /\bsrc\s*=\s*(["'])data:([^;]+);base64,([A-Za-z0-9+/=]+)\1/gi;

/**
 * HTML 转 markdown 前实时处理 base64 图片。
 *
 * 有 uploadFile 时上传为对象存储 key；没有 uploadFile 时删除 src，避免大体积 base64
 * 进入 turndown 或被 worker 结果回传。
 */
const processBase64Images = async (
  htmlContent: string,
  options: {
    uploadFile?: UploadFileHandler;
  } = {}
) => {
  const matches = Array.from(htmlContent.matchAll(htmlBase64SrcRegex));
  if (matches.length === 0) return htmlContent;

  const replacements = await batchRun({
    arr: matches,
    fn: async (match) => {
      const [, quote, mime, base64Data] = match;

      if (!options.uploadFile) {
        return `src=${quote}${quote}`;
      }

      try {
        const { key } = await uploadBase64Image({
          mime,
          base64: base64Data,
          uploadFile: options.uploadFile
        });
        return `src=${quote}${key}${quote}`;
      } catch (error) {
        logger.warn('Failed to upload parsed HTML base64 image', { mime, error });
        return `src=${quote}${quote}`;
      }
    },
    batchSize: htmlBase64UploadConcurrency
  });

  let result = '';
  let lastIndex = 0;

  for (const [matchIndex, match] of matches.entries()) {
    const [fullMatch] = match;
    const index = match.index ?? 0;

    result += htmlContent.slice(lastIndex, index);
    result += replacements[matchIndex];
    lastIndex = index + fullMatch.length;
  }

  return result + htmlContent.slice(lastIndex);
};

/** 表格和页面使用相同的媒体、链接和代码块规则。 */
const createConverter = () => {
  const turndownService = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    fence: '```',
    emDelimiter: '_',
    strongDelimiter: '**',
    linkStyle: 'inlined',
    linkReferenceStyle: 'full'
  });

  turndownService.remove(['i', 'script', 'iframe', 'style']);
  turndownService.use(gfm);

  // 保持历史列表续行的四空格缩进。按父列表一次索引全部元素，空列表项也占原编号。
  const numbers = new WeakMap<Node, number>();
  turndownService.addRule('listItem', {
    filter: 'li',
    replacement(content, node) {
      const parent = node.parentElement;
      let marker = '-   ';
      if (parent?.nodeName === 'OL') {
        if (!numbers.has(node)) {
          const start = Number(parent.getAttribute('start') || 1);
          Array.from(parent.children).forEach((child, i) => numbers.set(child, start + i));
        }
        marker = `${numbers.get(node)}.  `;
      }

      const body = content.replace(/^\n+/, '');
      let end = body.length;
      while (end > 0 && body[end - 1] === '\n') end--;
      const text = body.slice(0, end).replaceAll('\n', '\n    ');
      const trailing = end < body.length ? '\n    ' : '';
      return `${marker}${text}${trailing}${node.nextSibling ? '\n' : ''}`;
    }
  });

  // add custom handling for media tag
  turndownService.addRule('media', {
    filter: ['video', 'source', 'audio'],
    replacement: function (content, node) {
      const mediaNode = node as HTMLVideoElement | HTMLAudioElement | HTMLSourceElement;
      const src = mediaNode.getAttribute('src');
      const sources = mediaNode.getElementsByTagName('source');
      const firstSourceSrc = sources.length > 0 ? sources[0].getAttribute('src') : null;
      const mediaSrc = src || firstSourceSrc;

      if (mediaSrc) {
        return `[${mediaSrc}](${mediaSrc}) `;
      }

      return content;
    }
  });

  return turndownService;
};

export const html2md = async (
  html: string,
  options: {
    uploadFile?: UploadFileHandler;
  } = {}
): Promise<{
  rawText: string;
}> => {
  try {
    // Base64 img to id, otherwise it will occupy memory when going to md
    const processedHtml = await processBase64Images(html, {
      uploadFile: options.uploadFile
    });

    // if html is too large, return the original html
    if (processedHtml.length > MAX_HTML_SIZE) {
      return { rawText: processedHtml };
    }

    const md =
      convertSimpleTable(processedHtml, createConverter) ??
      convertWithTables(processedHtml, createConverter);

    return {
      rawText: simpleMarkdownText(md)
    };
  } catch (error) {
    if (options.uploadFile) {
      throw error;
    }

    logger.error('HTML to markdown conversion failed', { error });
    return {
      rawText: ''
    };
  }
};
