import RehypeKatex, { type Options as RehypeKatexOptions } from 'rehype-katex';
import { VFile } from 'vfile';

import { SINGLE_DOLLAR_MATH_CLASS } from './remarkSafeSingleDollarMath';

type KatexTransformer = ReturnType<typeof RehypeKatex>;
type HastRoot = Parameters<KatexTransformer>[0];
type HastRootContent = HastRoot['children'][number];
type HastElement = Extract<HastRootContent, { type: 'element' }>;
type HastElementContent = HastElement['children'][number];

const DEFAULT_ERROR_COLOR = '#cc0000';

/**
 * 受控 KaTeX 渲染插件：在复用 rehype-katex 的基础上区分隐式单 `$` 与显式公式定界符的失败降级策略。
 *
 * - 合法公式：直接复用 rehype-katex 渲染结果（仅执行一次 KaTeX 解析，无二次开销）；
 * - 隐式单 `$`（带 `SINGLE_DOLLAR_MATH_CLASS`）触发 KaTeX 报错时，还原为原始纯文本 `$...$`
 *   并与相邻文本节点合并，避免普通文本/JSON 中的同行 `$` 偶发配对被渲染成大片红色错误；
 * - 显式公式（`\(...\)`、`$$...$$`、`\[...\]`、```` ```math ````）触发 KaTeX 报错时，
 *   直接以原始未转义文本构造 `.katex-error` 节点，避免宽容重试丢失源码分组（如未知命令 `\fracc{1}{2}`）
 *   或泄露 HTML 转义实体。
 */
export function rehypeSafeKatex(options?: Readonly<RehypeKatexOptions> | null) {
  const runKatex = RehypeKatex(options);
  const errorColor = options?.errorColor || DEFAULT_ERROR_COLOR;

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

  const isMathClasses = (classes: string[]) =>
    classes.includes('language-math') ||
    classes.includes('math-display') ||
    classes.includes('math-inline');

  const isDisplayMathPre = (node: HastElement) =>
    node.tagName === 'pre' &&
    node.children.some(
      (child) =>
        child.type === 'element' &&
        child.tagName === 'code' &&
        getClassNames(child).includes('language-math')
    );

  const extractText = (node: HastRootContent): string => {
    if (node.type === 'text') return node.value;
    if (node.type === 'element') {
      return node.children.map(extractText).join('');
    }
    return '';
  };

  const appendMergedNode = <Extra extends HastRootContent = never>(
    list: Array<HastElementContent | Extra>,
    node: HastElementContent | Extra
  ) => {
    const last = list[list.length - 1];
    if (node.type === 'text' && last?.type === 'text') {
      list[list.length - 1] = { type: 'text', value: `${last.value}${node.value}` };
      return;
    }
    list.push(node);
  };

  return (tree: HastRoot, file: VFile): undefined => {
    const renderMathElement = ({
      child,
      isPreMath,
      classes
    }: {
      child: HastElement;
      isPreMath: boolean;
      classes: string[];
    }): HastElementContent[] => {
      const isSingleDollar =
        !isPreMath &&
        !classes.includes('math-display') &&
        classes.includes(SINGLE_DOLLAR_MATH_CLASS);
      const rawValue = extractText(child);

      // 隐式单 `$` 降级属于预期回退，用独立 VFile 隔离警告消息避免污染外层 file.messages。
      const targetFile = isSingleDollar ? new VFile() : file;
      const messageCountBefore = targetFile.messages.length;
      const wrapper: HastRoot = { type: 'root', children: [child] };
      runKatex(wrapper, targetFile);

      const failed = targetFile.messages.length > messageCountBefore;
      if (failed && isSingleDollar) {
        return [{ type: 'text', value: `$${rawValue}$` }];
      }

      if (failed) {
        // KaTeX 宽容重试遇到未知命令（如 \fracc{1}{2}）会返回普通 .katex 节点并吞掉花括号，
        // 显式公式失败时统一直接以原始文本构造 .katex-error 节点，保留错误样式与完整源码。
        const errorMessage = targetFile.messages[messageCountBefore];
        const title = String(errorMessage?.cause ?? errorMessage?.reason ?? '');
        return [
          {
            type: 'element',
            tagName: 'span',
            properties: {
              className: ['katex-error'],
              style: `color:${errorColor}`,
              ...(title ? { title } : {})
            },
            children: [{ type: 'text', value: rawValue }]
          }
        ];
      }

      return wrapper.children.filter((node) => node.type !== 'doctype');
    };

    const transformChildren = <Extra extends HastRootContent = never>(
      children: Array<HastElementContent | Extra>
    ): Array<HastElementContent | Extra> | undefined => {
      if (children.length === 0) return undefined;

      let replaced = false;
      const nextChildren: Array<HastElementContent | Extra> = [];

      for (const child of children) {
        if (child.type !== 'element') {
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
        for (const rendered of renderMathElement({ child, isPreMath, classes })) {
          appendMergedNode(nextChildren, rendered);
        }
      }

      return replaced ? nextChildren : undefined;
    };

    const visit = (parent: HastRoot | HastElement) => {
      if (parent.type === 'root') {
        const nextChildren = transformChildren(parent.children);
        if (nextChildren) parent.children = nextChildren;
        return;
      }
      const nextChildren = transformChildren(parent.children);
      if (nextChildren) parent.children = nextChildren;
    };

    visit(tree);
  };
}
