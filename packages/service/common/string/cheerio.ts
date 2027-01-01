import { isServerConfigError } from '@fastgpt/global/common/error/utils';
import { type UrlFetchParams, type UrlFetchResponse } from '@fastgpt/global/common/file/api';
import { replaceSensitiveText } from '@fastgpt/global/common/string/tools';
import { isAxiosError } from 'axios';
import * as cheerio from 'cheerio';
import { axios } from '../api/axios';
import { getSafeHttpErrorLog } from '../api/httpError';
import { htmlToMarkdown } from './utils';
import { isInternalAddress } from '../system/utils';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.HTTP.ERROR);

/** 日志记录前剔除 URL 中的凭据、查询参数与锚点，避免泄露签名或敏感参数。 */
const sanitizeUrlForLog = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return replaceSensitiveText(rawUrl.replace(/[?#].*$/, ''));
  }
};

export const cheerioToHtml = ({
  fetchUrl,
  $,
  selector
}: {
  fetchUrl: string;
  $: cheerio.CheerioAPI;
  selector?: string;
}) => {
  const { origin, protocol } = new URL(fetchUrl);

  const usedSelector = selector || 'body';
  const selectDom = $(usedSelector);

  // 先移除无关节点，只有图标的链接清理后也应被判空。
  selectDom.find('i,script,style').remove();

  /**
   * 把页面里的相对地址补全为绝对地址。
   * `//`、`/` 开头的沿用原来的拼接方式；`a.png`、`./a.png`、`../a.png` 这类路径相对地址
   * 要相对当前页面解析，否则写进知识库后会被当成相对 FastGPT 自己的地址，图片和链接都会失效。
   * 已带协议（https:、mailto:、data: 等）的地址和页内锚点 `#xxx` 保持不变。
   */
  const toAbsoluteUrl = (value: string) => {
    if (value.startsWith('//')) return protocol + value;
    if (value.startsWith('/')) return origin + value;
    if (value.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(value)) return value;
    try {
      return new URL(value, fetchUrl).href;
    } catch {
      return value;
    }
  };

  // 合并链接和媒体遍历，直接读写 DOM 属性，避免为每次取值和赋值创建 Cheerio 包装对象。
  selectDom.find('a,img,video,source,audio,iframe').each((_, el) => {
    const isLink = el.name === 'a';
    // 有子元素的链接（如图片链接）始终保留，无需再遍历整棵子树提取文本。
    if (isLink && !el.children.some((child) => 'attribs' in child) && !$.text(el.children).trim()) {
      $(el).remove();
      return;
    }

    const attr = isLink ? 'href' : 'src';
    const value = el.attribs[attr];
    if (value) el.attribs[attr] = toAbsoluteUrl(value);
  });

  const html = selectDom
    .map((item, dom) => {
      return $(dom).html();
    })
    .get()
    .join('\n');

  const title = $('head title').text() || $('h1:first').text() || fetchUrl;

  return {
    html,
    title,
    usedSelector
  };
};
export const urlsFetch = async ({
  urlList,
  selector
}: UrlFetchParams): Promise<UrlFetchResponse> => {
  urlList = urlList.filter((url) => /^(http|https):\/\/[^ "]+$/.test(url));

  const response = await Promise.all(
    urlList.map(async (url) => {
      const isInternal = await isInternalAddress(url);
      if (isInternal) {
        return {
          url,
          title: '',
          content: 'Cannot fetch internal url',
          selector: ''
        };
      }

      try {
        const fetchRes = await axios.get(url, {
          timeout: 30000
        });

        const $ = cheerio.load(fetchRes.data);
        const { title, html, usedSelector } = cheerioToHtml({
          fetchUrl: url,
          $,
          selector
        });

        const md = await htmlToMarkdown(html);
        if (!md) {
          logger.warn('Fetched url content is empty after markdown conversion', {
            url: sanitizeUrlForLog(url),
            status: fetchRes.status,
            htmlLength: html.length,
            usedSelector
          });
        }

        return {
          url,
          title,
          content: md,
          selector: usedSelector
        };
      } catch (error) {
        if (isServerConfigError(error)) {
          throw error;
        }
        logger.warn('Failed to fetch url content', {
          url: sanitizeUrlForLog(url),
          error: isAxiosError(error) ? getSafeHttpErrorLog(error) : error
        });

        return {
          url,
          title: '',
          content: '',
          selector: ''
        };
      }
    })
  );

  return response;
};

/** 默认按 HTML5 解析，网站同步可指定原有的 htmlparser2 解析模式。 */
export const loadContentByCheerio = async (content: string, options?: cheerio.CheerioOptions) =>
  cheerio.load(content, options);
