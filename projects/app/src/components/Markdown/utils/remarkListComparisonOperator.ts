type MdastPosition = {
  start?: { offset?: number };
  end?: { offset?: number };
};

type MdastText = {
  type: 'text';
  value: string;
  position?: MdastPosition;
};

type MdastParent = {
  type: string;
  children: MdastNode[];
  position?: MdastPosition;
};

type MdastNode =
  | MdastText
  | MdastParent
  | {
      type: string;
      [key: string]: unknown;
    };

type VFileLike = {
  value?: unknown;
};

// 仅匹配列表项首位形如 `> 25`、`>= 100`、`> $100`、`> ¥100`、`> -5` 的数值比较表达式。
const COMPARISON_QUOTE_PATTERN = /^>(=?\s*[$¥￥€£+-]?\d)/;
const QUOTED_CONTINUATION_LINE_PATTERN = /\n[ \t]*>/;
const QUOTE_MARKER_PREFIX_PATTERN = /^>[ \t]?/;

const isParentNode = (node: MdastNode): node is MdastParent =>
  Array.isArray((node as MdastParent).children);

const prependMarkerToParagraph = (paragraph: MdastParent, marker: string) => {
  const firstChild = paragraph.children[0];
  if (
    firstChild &&
    firstChild.type === 'text' &&
    typeof (firstChild as MdastText).value === 'string'
  ) {
    (firstChild as MdastText).value = `${marker}${(firstChild as MdastText).value}`;
    delete firstChild.position;
    return;
  }
  paragraph.children.unshift({ type: 'text', value: marker });
};

/**
 * Remark 插件：将列表项首位误判为引用块的数值比较符（如 `- > 25: 偏贵`、`1. >= 100`）还原为普通文本。
 *
 * 仅处理 `listItem` 下单段且无续行 `>` 的 `blockquote`：
 * - 普通引用（`- > 引用文本`）、多行引用（`- > 2025年\n  > 增长`）与列表外引用（`> 25`）保持原样；
 * - 还原时保留段落内已有的行内节点（加粗、链接、代码、公式、引用角标）。
 */
export const remarkListComparisonOperator = () => (tree: MdastNode, file?: VFileLike) => {
  const source = typeof file?.value === 'string' ? file.value : '';
  if (!source || !source.includes('>')) return;

  const visit = (node: MdastNode) => {
    if (!isParentNode(node)) return;

    if (node.type === 'listItem' && node.children.length > 0) {
      const firstChild = node.children[0];
      if (
        firstChild.type === 'blockquote' &&
        isParentNode(firstChild) &&
        firstChild.children.length === 1 &&
        firstChild.children[0].type === 'paragraph' &&
        isParentNode(firstChild.children[0])
      ) {
        const startOffset = firstChild.position?.start?.offset;
        const endOffset = firstChild.position?.end?.offset;
        if (startOffset !== undefined && endOffset !== undefined) {
          const rawQuote = source.slice(startOffset, endOffset);
          if (
            COMPARISON_QUOTE_PATTERN.test(rawQuote) &&
            !QUOTED_CONTINUATION_LINE_PATTERN.test(rawQuote)
          ) {
            const marker = rawQuote.match(QUOTE_MARKER_PREFIX_PATTERN)?.[0] ?? '>';
            const paragraph = firstChild.children[0];
            prependMarkerToParagraph(paragraph, marker);
            node.children[0] = paragraph;
          }
        }
      }
    }

    node.children.forEach(visit);
  };

  visit(tree);
};
