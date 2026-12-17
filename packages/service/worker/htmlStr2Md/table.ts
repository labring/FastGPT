import type TurndownService from 'turndown';
import { workerEnv } from '../env';
import { getWorkerLogger } from '../utils/logger';

const logger = getWorkerLogger();
const MAX_COLSPAN = 1000;
const EMPTY_COLUMN = ' |    ';
const CLEAR_DEPTH = 512;

/** A markdown table's second line, `| --- |` with optional alignment colons. */
const isDivider = (line?: string) => !!line && /^\|(?:\s*:?-{3,}:?\s*\|)+$/.test(line);

/** The cells a converted row holds, colspan padding included: its unescaped pipes, less one. */
const cellCount = (line: string) => Math.max((line.match(/(?<!\\)\|/g) || []).length - 1, 0);

/** 保持 GFM 插件的表头语义，包括多行 thead 和空 thead 后的首行。 */
const isHeadingRow = (row: TurndownService.Node) => {
  const section = row.parentNode;
  if (!section) return false;
  if (section.nodeName === 'THEAD') return true;
  if (section.firstChild !== row) return false;
  const previous = section.previousSibling;
  const firstBody =
    section.nodeName === 'TBODY' &&
    (!previous || (previous.nodeName === 'THEAD' && !previous.textContent?.trim()));
  return (
    (section.nodeName === 'TABLE' || firstBody) &&
    Array.from(row.childNodes).every((child) => child.nodeName === 'TH')
  );
};

/** 读取可见文字并清空 Turndown 私有 DOM 中的表格，避免再次转换失效节点。 */
const consumeTableText = (table: HTMLElement) => {
  const parts: string[] = [];
  const pending: { node: Node; depth: number }[] = [{ node: table, depth: 0 }];
  const subtrees: Node[] = [];
  while (pending.length) {
    const { node, depth } = pending.pop()!;
    const tag = node.nodeName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IFRAME') continue;
    if (node.nodeType === 3) {
      parts.push(node.nodeValue ?? '');
      continue;
    }
    if (tag === 'TR' || tag === 'CAPTION') parts.push('\n');
    if ((tag === 'TD' || tag === 'TH') && node.previousSibling) parts.push('\t');
    if (tag === 'BR' || tag === 'P' || tag === 'DIV' || tag === 'LI') parts.push(' ');
    if (tag === 'IMG') parts.push((node as HTMLImageElement).alt || '');
    if (depth % CLEAR_DEPTH === 0 && node.firstChild) subtrees.push(node);
    for (let child = node.lastChild; child; child = child.previousSibling) {
      pending.push({ node: child, depth: depth + 1 });
    }
  }
  // Domino 删除子树时会递归访问后代。极深的表格从底部分段清空，避免清理时再次溢栈。
  for (const node of subtrees.reverse()) node.textContent = '';
  return parts
    .join('')
    .replace(/ +/g, ' ')
    .replace(/ *([\t\n]) */g, '$1')
    .trim();
};

/** 缺省和零值沿用一列，其他数字限制到 1000 列，非法输入交给整张表降级处理。 */
const getColumnSpan = (cell: Element) => {
  const value = cell.getAttribute('colspan')?.trim();
  if (value === undefined) return 1;
  if (!/^\d+$/.test(value)) return undefined;
  return Math.max(1, Math.min(MAX_COLSPAN, Number(value)));
};

type TableState = { width: number | null; caption: string; text?: string };
type TableLayout =
  | { width: number | null; extraColumns: number }
  | { reason: 'invalid_span' | 'expansion_limit' };

/** 在生成空列前检查跨列、表头补位和多行 thead 分隔线的总放大量。 */
const inspectTable = (table: HTMLTableElement, remaining: number): TableLayout => {
  const rows = table.rows;
  if (
    !rows ||
    (rows.length === 1 && rows[0].childNodes.length <= 1) ||
    table.querySelector('table')
  ) {
    return { width: null, extraColumns: 0 };
  }

  let width = 0;
  let expandedWidth = 0;
  let extraColumns = 0;
  let headings = 0;
  for (const row of Array.from(rows)) {
    const cells = row.childNodes.length;
    width = Math.max(width, cells);
    if (isHeadingRow(row)) headings++;
    let columns = cells;
    for (let cell = row.firstElementChild; cell; cell = cell.nextElementSibling) {
      if (cell.nodeName !== 'TD' && cell.nodeName !== 'TH') continue;
      const colspan = getColumnSpan(cell);
      const rowspan = cell.getAttribute('rowspan')?.trim();
      if (colspan === undefined || (rowspan !== undefined && !/^\d+$/.test(rowspan))) {
        return { reason: 'invalid_span' };
      }
      columns += colspan - 1;
    }
    extraColumns += columns - cells;
    expandedWidth = Math.max(expandedWidth, columns);
    if (extraColumns > remaining) return { reason: 'expansion_limit' };
  }
  // 首行和分隔线最多各补一次跨列差值。额外表头行按整表物理宽度重复生成分隔线。
  extraColumns += 2 * (expandedWidth - width) + Math.max(0, headings - 1) * width;
  return extraColumns > remaining ? { reason: 'expansion_limit' } : { width, extraColumns };
};

const formatTable = (content: string, caption: string, width: number | null) => {
  const title = caption ? `${caption}\n\n` : '';
  // Leave a table the plugin lays out as paragraphs exactly as it is.
  if (width === null) return `${title}${content}`;

  const lines = content.replace(/\n+/g, '\n').trim().split('\n');
  // GFM drops every cell past the header's width, so the header has to
  // be as wide as the widest row, not only as wide as the first one.
  const columns = lines.reduce((widest, line) => Math.max(widest, cellCount(line)), 0);
  if (columns < 1) return `\n\n${title}${lines.join('\n')}\n\n`;

  const hasHeader = isDivider(lines[1]);
  const header = lines[0] + '     |'.repeat(Math.max(columns - cellCount(lines[0]), 0));
  const divider = hasHeader
    ? lines[1] + ' --- |'.repeat(Math.max(columns - cellCount(lines[1]), 0))
    : `|${' --- |'.repeat(columns)}`;
  const body = lines.slice(hasHeader ? 2 : 1);
  return `\n\n${title}${[header, divider, ...body].join('\n')}\n\n`;
};

/**
 * Turndown 先选择父规则，再转换子节点，最后才调用父规则的 replacement。
 * 用当前表格栈隔离嵌套布局。仅在表内转换抛错时额外遍历一次文档，逐表隔离故障。
 */
export const convertWithTables = (html: string, createConverter: () => TurndownService) => {
  const service = createConverter();
  const tables: TableState[] = [];
  // 页面共享空列预算，避免多张表分别放大到整页上限。普通单元格和正文不占这个额度。
  const maxExtraColumns = Math.floor(workerEnv.MAX_HTML_TRANSFORM_CHARS / EMPTY_COLUMN.length);
  let remaining = maxExtraColumns;
  const warned = new Set<string>();
  const fallback = (node: HTMLElement, reason: string) => {
    if (!warned.has(reason)) {
      warned.add(reason);
      logger.warn('HTML table converted to plain text', { reason });
    }
    return consumeTableText(node);
  };

  service.addRule('tableCell', {
    filter: ['th', 'td'],
    replacement(content, node) {
      const width = tables.at(-1)?.width;
      if (width === null || width === undefined) return content;
      const prefix = node.previousSibling ? ' ' : '| ';
      const value = content.trim().replace(/\n\r?/g, '<br>').replace(/\|+/g, '\\|').padEnd(3);
      const span = getColumnSpan(node as HTMLTableCellElement) ?? 1;
      return `${prefix}${value}${EMPTY_COLUMN.repeat(span - 1)} |`;
    }
  });
  service.addRule('tableRow', {
    filter: 'tr',
    replacement(content, node) {
      const width = tables.at(-1)?.width;
      if (width === null || width === undefined) return content;
      const divider = width && isHeadingRow(node) ? `\n|${' --- |'.repeat(width)}` : '';
      return `\n${content}${divider}`;
    }
  });
  service.addRule('tableCaption', {
    filter: 'caption',
    replacement(content) {
      const current = tables.at(-1);
      if (current) current.caption = content.trim();
      return '';
    }
  });
  service.addRule('tableHeader', {
    filter(node) {
      if (node.nodeName !== 'TABLE') return false;
      const current: TableState = { width: null, caption: '' };
      tables.push(current);
      const layout = inspectTable(node as HTMLTableElement, remaining);
      if ('reason' in layout) {
        current.text = fallback(node, layout.reason);
      } else {
        current.width = layout.width;
        remaining -= layout.extraColumns;
      }
      return true;
    },
    replacement(content) {
      const current = tables.at(-1)!;
      const result =
        current.text === undefined
          ? formatTable(content, current.caption, current.width)
          : `\n\n${current.text}\n\n`;
      tables.pop();
      return result;
    }
  });

  try {
    return service.turndown(html);
  } catch (error) {
    if (!tables.length) throw error;
    // 使用已完成图片替换的 HTML，避免重新上传。表外的异常仍按原调用方契约传播。
    const recovery = createConverter();
    remaining = maxExtraColumns;
    let rendered = '';
    recovery.addRule('isolatedTable', {
      filter(node) {
        if (node.nodeName !== 'TABLE') return false;
        tables.length = 0;
        const before = remaining;
        try {
          rendered = service.turndown(node.outerHTML);
          node.textContent = '';
        } catch {
          remaining = before;
          rendered = fallback(node, 'conversion_error');
        }
        return true;
      },
      replacement: () => `\n\n${rendered}\n\n`
    });
    return recovery.turndown(html);
  }
};
