import type TurndownService from 'turndown';

const MIN_TABLE_CHARS = 15_000;

/** 只允许无属性的正文块包围表格，避免误识别注释、脚本、代码、其他表格内的片段。 */
const hasSimpleSurroundings = (before: string, after: string) => {
  const stack: string[] = [];
  const tag = /<(\/?)(h[1-6]|p|main|div|section|article)>/y;
  const read = (part: string) => {
    let at = part.indexOf('<');
    while (at !== -1) {
      tag.lastIndex = at;
      const match = tag.exec(part);
      if (!match) return false;
      if (match[1]) {
        if (stack.pop() !== match[2]) return false;
      } else {
        stack.push(match[2]);
      }
      at = part.indexOf('<', tag.lastIndex);
    }
    return true;
  };
  return (
    read(before) &&
    stack.every((name) => name !== 'p' && !name.startsWith('h')) &&
    read(after) &&
    !stack.length
  );
};

/**
 * 仅接受显式闭合的等宽行与无需转义的文本或简单链接。
 * sticky 匹配固定在当前游标，任何未消费的字符都使整张表退回 DOM 转换。
 */
const scanRows = (rows: string) => {
  const cell =
    /<(td|th)>(?:<a href="([a-zA-Z0-9./:-]+)">)?([a-zA-Z0-9\u4e00-\u9fff ,.:/，。：-]+)(<\/a>)?<\/\1>/y;
  const lines: string[] = [];
  let width = 0;
  let at = 0;
  while (rows.startsWith('<tr>', at)) {
    at += 4;
    let columns = 0;
    let line = '|';
    while (!rows.startsWith('</tr>', at)) {
      cell.lastIndex = at;
      const match = cell.exec(rows);
      if (!match) return;
      const [, tag, href, value, closingLink] = match;
      if (
        (width && tag === 'th') ||
        !!href !== !!closingLink ||
        !/[a-zA-Z0-9\u4e00-\u9fff]/.test(value) ||
        value.startsWith(' ') ||
        value.endsWith(' ') ||
        value.includes('  ')
      )
        return;
      line += href ? ` [${value}](${href}) |` : ` ${value} |`;
      columns++;
      at = cell.lastIndex;
    }
    if (!columns || (width && width !== columns)) return;
    lines.push(line);
    if (!width) {
      width = columns;
      lines.push(`|${' --- |'.repeat(width)}`);
    }
    at += 5;
  }
  // 首行、分隔线和至少一行数据。
  if (at === rows.length && lines.length >= 3) return lines.join('\n');
};

/** 大表直接生成 Markdown，外围正文仍交给 Turndown 处理段落和标题。 */
export const convertSimpleTable = (html: string, createConverter: () => TurndownService) => {
  if (html.length < MIN_TABLE_CHARS) return;
  const start = html.indexOf('<table>');
  if (start < 0) return;
  const end = html.indexOf('</table>', start + 7);
  if (end < 0 || end + 8 - start < MIN_TABLE_CHARS) return;

  const before = html.slice(0, start);
  const after = html.slice(end + 8);
  if (!hasSimpleSurroundings(before, after)) return;

  const body = html.slice(start + 7, end);
  const rows = body.startsWith('<tbody>') && body.endsWith('</tbody>') ? body.slice(7, -8) : body;
  const markdown = scanRows(rows);
  if (!markdown || (!before && !after)) return markdown;

  // 外围已排除其他表格，原位置只需保留一个空表，避免把 Markdown 作为 HTML 重新解析。
  const service = createConverter();
  service.addRule('simpleTable', {
    filter: 'table',
    replacement: () => `\n\n${markdown}\n\n`
  });
  return service.turndown(`${before}<table></table>${after}`);
};
