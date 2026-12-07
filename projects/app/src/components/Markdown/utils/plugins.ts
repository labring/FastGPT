import type { PluggableList } from 'unified';
import RemarkMath from 'remark-math';
import RemarkBreaks from 'remark-breaks';
import RemarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough';
import RehypeExternalLinks from 'rehype-external-links';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import { isSafeImgSrc } from '@fastgpt/global/common/string/url';

import { fastgptMarkdownSanitizeSchema } from './sanitizeSchema';
import { rehypeImageCitations } from './rehypeImageCitations';
import { rehypeSafeKatex } from './rehypeSafeKatex';
import { rehypeTablePipes } from './rehypeTablePipes';
import { remarkCjkAutolink } from './remarkCjkAutolink';
import { remarkSafeSingleDollarMath } from './remarkSafeSingleDollarMath';

/**
 * Markdown Remark 解析插件配置：
 * - remarkCjkFriendly: 修正中文/CJK 全角标点紧贴加粗/斜体时解析失效的边界
 * - RemarkMath + remarkSafeSingleDollarMath: 解析 LaTeX 公式（原生支持 `\(...\)` 显式行内公式，并对原生单 `$` 按 Pandoc 规则防货币误判）
 * - RemarkGfm + remarkCjkFriendlyGfmStrikethrough: 启用 GFM 扩展（均关闭单波浪线误删，支持 CJK 删除线边界）
 * - remarkCjkAutolink: 在 CJK / 全角标点处截断 GFM 裸链接（保留路径内成对全角括号及其续段）
 * - RemarkBreaks: 将软换行转换为真实 <br> 换行
 */
export const markdownRemarkPlugins: PluggableList = [
  remarkCjkFriendly,
  RemarkMath,
  remarkSafeSingleDollarMath,
  [RemarkGfm, { singleTilde: false }],
  [remarkCjkFriendlyGfmStrikethrough, { singleTilde: false }],
  remarkCjkAutolink,
  RemarkBreaks
];

/**
 * Markdown Rehype 渲染与安全净化插件流水线：
 * 1. rehypeRaw: 将 Markdown 中的原生 HTML 标签还原为 HAST 抽象语法树节点
 * 2. rehypeSanitize: 基于严格白名单彻底剥离 script/style/on* 事件/非法协议
 * 3. rehypeTablePipes: 恢复表格代码和公式中的管道符实体，保留 LaTeX 语义
 * 4. rehypeSafeKatex: 渲染 KaTeX 数学公式，隐式单 `$` 解析失败时还原为原始纯文本
 * 5. RehypeExternalLinks: 外部链接自动添加 target="_blank" 及 noopener 保护
 * 6. rehypeImageCitations: FastGPT 专属引用与图片居中增强插件
 */
export const markdownBaseRehypePlugins: PluggableList = [
  rehypeRaw,
  [rehypeSanitize, fastgptMarkdownSanitizeSchema],
  rehypeTablePipes,
  rehypeSafeKatex,
  [RehypeExternalLinks, { target: '_blank', rel: ['noopener', 'noreferrer'] }],
  rehypeImageCitations
];
/**
 * 链接与多媒体地址安全清洗函数：
 * 针对图片等 src 属性，仅放行合法 http/https/合法 base64 图片，阻断 javascript: 等伪协议
 */
export const markdownUrlTransform = (val: string, key?: string) => {
  if (key === 'src') {
    return isSafeImgSrc(val) ? val : '';
  }
  return val;
};
