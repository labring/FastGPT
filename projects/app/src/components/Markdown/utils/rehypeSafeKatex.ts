import RehypeKatex, { type Options as RehypeKatexOptions } from 'rehype-katex';
import { VFile } from 'vfile';

import { SINGLE_DOLLAR_MATH_CLASS } from './remarkSafeSingleDollarMath';

type HastText = {
  type: 'text';
  value: string;
};

type HastElement = {
  type: 'element';
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
};

type HastNode =
  | HastElement
  | HastText
  | {
      type: string;
      children?: HastNode[];
      value?: string;
      [key: string]: unknown;
    };

type HastRoot = {
  type: 'root';
  children: HastNode[];
};

const isElement = (node: HastNode): node is HastElement =>
  node.type === 'element' && typeof (node as HastElement).tagName === 'string';

const isText = (node: HastNode): node is HastText =>
  node.type === 'text' && typeof (node as HastText).value === 'string';

const getClassNames = (node: HastElement): string[] => {
  const className = node.properties?.className;
  if (Array.isArray(className)) {
    return className.filter((item): item is string => typeof item === 'string');
  }
  if (typeof className === 'string') {
    return className.split(/\s+/).filter(Boolean);
  }
  return [];
};

/**
 * 受控 KaTeX 渲染插件：在复用 rehype-katex 的基础上区分隐式单 `$` 与显式公式定界符的失败降级策略。
 *
 * - 合法公式：直接复用 rehype-katex 渲染结果（仅执行一次 KaTeX 解析，无二次开销）；
 * - 隐式单 `$`（带 `SINGLE_DOLLAR_MATH_CLASS`）触发 KaTeX 报错时，还原为原始纯文本 `$...$`
 *   并与相邻文本节点合并，避免普通文本/JSON 中的同行 `$` 偶发配对被渲染成大片红色错误；
 * - 显式公式（`\(...\)`、`$$...$$`、`\[...\]`、```` ```math ````）触发 KaTeX 报错时，
 *   保留 `.katex-error` 错误提示，但用原始未转义文本填充子节点，避免错误回退泄露 HTML 转义实体。
 */
export function rehypeSafeKatex(options?: Readonly<RehypeKatexOptions> | null) {
  const runKatex = RehypeKatex(options);

  return (tree: HastRoot, file: VFile): undefined => {
    const isMathClasses = (classes: string[]) =>
      classes.includes('language-math') ||
      classes.includes('math-display') ||
      classes.includes('math-inline');

    const isDisplayMathPre = (node: HastElement) =>
      node.tagName === 'pre' &&
      node.children.some(
        (child) =>
          isElement(child) &&
          child.tagName === 'code' &&
          getClassNames(child).includes('language-math')
      );

    const extractText = (node: HastNode): string => {
      if (isText(node)) return node.value;
      if (Array.isArray(node.children)) {
        return node.children.map(extractText).join('');
      }
      return '';
    };

    const findKatexErrorSpan = (nodes: HastNode[]): HastElement | undefined => {
      for (const node of nodes) {
        if (!isElement(node)) continue;
        if (getClassNames(node).includes('katex-error')) return node;
        const nested = findKatexErrorSpan(node.children);
        if (nested) return nested;
      }
      return undefined;
    };

    const appendMergedNode = (list: HastNode[], node: HastNode) => {
      const last = list[list.length - 1];
      if (isText(node) && last && isText(last)) {
        list[list.length - 1] = { type: 'text', value: `${last.value}${node.value}` };
        return;
      }
      list.push(node);
    };

    const visit = (parent: HastRoot | HastElement) => {
      if (!Array.isArray(parent.children) || parent.children.length === 0) return;

      let replaced = false;
      const nextChildren: HastNode[] = [];

      for (const child of parent.children) {
        if (!isElement(child)) {
          appendMergedNode(nextChildren, child);
          continue;
        }

        const isPreMath = isDisplayMathPre(child);
        const classes = isPreMath ? [] : getClassNames(child);
        const isMathNode = isPreMath || isMathClasses(classes);

        if (!isMathNode) {
          visit(child);
          appendMergedNode(nextChildren, child);
          continue;
        }

        replaced = true;
        const isSingleDollar =
          !isPreMath &&
          !classes.includes('math-display') &&
          classes.includes(SINGLE_DOLLAR_MATH_CLASS);
        const rawValue = extractText(child);

        // 隐式单 `$` 降级属于预期回退，用独立 VFile 隔离警告消息避免污染外层 file.messages。
        const targetFile = isSingleDollar ? new VFile() : file;
        const messageCountBefore = targetFile.messages.length;
        const wrapper: HastRoot = { type: 'root', children: [child] };
        runKatex(wrapper as Parameters<typeof runKatex>[0], targetFile);

        const failed = targetFile.messages.length > messageCountBefore;
        if (failed && isSingleDollar) {
          appendMergedNode(nextChildren, { type: 'text', value: `$${rawValue}$` });
          continue;
        }

        if (failed) {
          const errorSpan = findKatexErrorSpan(wrapper.children);
          if (errorSpan) {
            errorSpan.children = [{ type: 'text', value: rawValue }];
          }
        }

        for (const rendered of wrapper.children) {
          appendMergedNode(nextChildren, rendered);
        }
      }

      if (replaced) {
        parent.children = nextChildren;
      }
    };

    visit(tree);
  };
}
