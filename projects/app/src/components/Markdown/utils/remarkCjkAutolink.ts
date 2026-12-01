import type { Processor } from 'unified';

type MdastPositionPoint = {
  offset?: number;
};

type MdastPosition = {
  start?: MdastPositionPoint;
  end?: MdastPositionPoint;
};

type MdastText = {
  type: 'text';
  value: string;
  position?: MdastPosition;
};

type MdastLink = {
  type: 'link';
  url: string;
  title?: string | null;
  children: MdastNode[];
  position?: MdastPosition;
};

type MdastParent = {
  type: string;
  children: MdastNode[];
  position?: MdastPosition;
};

type MdastNode =
  | MdastText
  | MdastLink
  | MdastParent
  | {
      type: string;
      [key: string]: unknown;
    };

type MicromarkState = (code: number | null) => MicromarkState | undefined;
type MicromarkConstruct = {
  name?: string;
  tokenize?: (
    this: unknown,
    effects: MicromarkEffects,
    ok: MicromarkState,
    nok: MicromarkState
  ) => MicromarkState;
  [key: string]: unknown;
};
type MicromarkConstructValue = MicromarkConstruct | MicromarkConstruct[] | null | undefined;
type MicromarkEffects = {
  attempt: (
    construct: MicromarkConstructValue,
    ok?: MicromarkState,
    nok?: MicromarkState
  ) => MicromarkState;
  check: (
    construct: MicromarkConstructValue,
    ok?: MicromarkState,
    nok?: MicromarkState
  ) => MicromarkState;
  [key: string]: unknown;
};
type MicromarkExtension = {
  text?: Record<string, MicromarkConstructValue>;
  [key: string]: unknown;
};
type FromMarkdownExtension = {
  transforms?: Array<(tree: MdastNode) => void>;
};
type ProcessorData = {
  micromarkExtensions?: MicromarkExtension[];
  fromMarkdownExtensions?: Array<FromMarkdownExtension | FromMarkdownExtension[]>;
};

// 全角及 CJK 标点集合：覆盖中文常用标点、书名号/括号、全角 ASCII 标点、竖排标点与弯引号/破折号/省略号。
// 不包含汉字、假名、谚文等文字字符，确保 https://zh.wikipedia.org/wiki/中文 等合法非 ASCII 路径不受影响。
const CJK_PUNCTUATION_PATTERN = /[、-〃〈-】〔-〟〰︐-︙︰-﹏！-／：-＠［-｀｛-･‘’“”—…]/;
const AUTOLINK_PREFIXES = ['', 'http://', 'https://', 'mailto:', 'xmpp:'] as const;
const BARE_AUTOLINK_PREFIX_PATTERN = /^(?:https?:\/\/|mailto:|xmpp:|www\.)$/i;

const isCjkPunctuationCode = (code: number | null) =>
  typeof code === 'number' &&
  code > 0x7f &&
  CJK_PUNCTUATION_PATTERN.test(String.fromCodePoint(code));

/**
 * 包装 micromark 裸链分词器，使 CJK 标点作为虚拟边界（null）提前终止 URL 扫描。
 *
 * GFM 规范只在空白符处终止裸链扫描且只回溯 ASCII 标点，导致中文标点及其后的
 * Markdown 语法（如 **加粗**、`代码`、[引用](CITE)）被一并吞入链接。
 * 在分词层截断后，GFM 自带的尾随 ASCII 标点裁剪与后续行内语法解析均可自动生效。
 */
type VirtualBoundaryContext = {
  pendingRealCode: number | undefined;
  wrappedStates: WeakSet<MicromarkState>;
};

const wrapAutolinkTokenizer = (
  tokenize: NonNullable<MicromarkConstruct['tokenize']>,
  sharedContext?: VirtualBoundaryContext
): NonNullable<MicromarkConstruct['tokenize']> => {
  return function wrappedTokenize(this: unknown, effects, ok, nok) {
    const context: VirtualBoundaryContext = sharedContext ?? {
      pendingRealCode: undefined,
      wrappedStates: new WeakSet()
    };
    let exited = false;

    const wrapExit = (callback?: MicromarkState): MicromarkState | undefined => {
      if (typeof callback !== 'function') return callback;
      return (code) => {
        exited = true;
        if (code === null && context.pendingRealCode !== undefined) {
          const realCode = context.pendingRealCode;
          context.pendingRealCode = undefined;
          return callback(realCode);
        }
        context.pendingRealCode = undefined;
        return callback(code);
      };
    };

    const wrapState = (state?: MicromarkState): MicromarkState | undefined => {
      if (exited || typeof state !== 'function' || context.wrappedStates.has(state)) return state;
      const wrapped: MicromarkState = (code) => {
        const next = isCjkPunctuationCode(code)
          ? ((context.pendingRealCode = code as number), state(null))
          : (code !== null && (context.pendingRealCode = undefined), state(code));
        return exited ? next : wrapState(next);
      };
      context.wrappedStates.add(wrapped);
      return wrapped;
    };

    const wrapConstruct = (construct: MicromarkConstructValue): MicromarkConstructValue => {
      if (construct === null || construct === undefined) return construct;
      if (Array.isArray(construct)) {
        return construct.map((item) => wrapConstruct(item) as MicromarkConstruct);
      }
      if (typeof construct.tokenize === 'function') {
        return { ...construct, tokenize: wrapAutolinkTokenizer(construct.tokenize, context) };
      }
      return construct;
    };

    const wrappedEffects: MicromarkEffects = {
      ...effects,
      attempt: (construct, ok2, nok2) =>
        effects.attempt(wrapConstruct(construct), wrapState(ok2), wrapState(nok2)),
      check: (construct, ok2, nok2) =>
        effects.check(wrapConstruct(construct), wrapState(ok2), wrapState(nok2))
    };

    return wrapState(
      tokenize.call(
        this,
        wrappedEffects,
        wrapExit(ok) as MicromarkState,
        wrapExit(nok) as MicromarkState
      )
    ) as MicromarkState;
  };
};

const isParentNode = (node: MdastNode): node is MdastParent =>
  Array.isArray((node as MdastParent).children);

const isLiteralAutolink = (node: MdastNode): node is MdastLink & { children: [MdastText] } => {
  if (node.type !== 'link') return false;
  const link = node as MdastLink;
  if (link.children.length !== 1 || typeof link.url !== 'string') return false;

  const child = link.children[0];
  if (child.type !== 'text' || typeof (child as MdastText).value !== 'string') return false;
  const textChild = child as MdastText;

  // 裸链的文本与链接位置完全重合；显式 [url](url) 与 <url> 包含定界符，起止偏移不同。
  const linkStart = link.position?.start?.offset;
  const linkEnd = link.position?.end?.offset;
  const childStart = textChild.position?.start?.offset;
  const childEnd = textChild.position?.end?.offset;
  const hasLinkPos = linkStart !== undefined && linkEnd !== undefined;
  const hasChildPos = childStart !== undefined && childEnd !== undefined;
  if (hasLinkPos !== hasChildPos) return false;
  if (hasLinkPos && (linkStart !== childStart || linkEnd !== childEnd)) return false;

  return AUTOLINK_PREFIXES.some((prefix) => link.url === `${prefix}${textChild.value}`);
};

/**
 * Remark 插件：在 CJK / 全角标点处截断 GFM 裸链接，避免中文标点与后续正文被吞入 href。
 *
 * 必须注册在 remark-gfm 之后。通过两层协同完成零额外依赖的根因修正：
 * 1. 分词层（micromark）：拦截 protocolAutolink / wwwAutolink，使 URL 在 CJK 标点前自然闭合；
 * 2. AST 兜底（fromMarkdown）：对由 mdast-util-gfm-autolink-literal 兜底生成的裸链（如全角括号
 *    后的 www.example.com），按 CJK 标点切分并复用宿主 GFM transform 重新识别有效链接。
 */
export function remarkCjkAutolink(this: Processor) {
  const data = this.data() as ProcessorData;

  // 1. 包装已注册的 GFM 裸链分词器（克隆结构，不修改第三方模块共享对象）。
  const micromarkExtensions = data.micromarkExtensions;
  if (Array.isArray(micromarkExtensions)) {
    const patchConstruct = (construct: MicromarkConstructValue): MicromarkConstructValue => {
      if (construct === null || construct === undefined) return construct;
      if (Array.isArray(construct)) {
        return construct.map((item) => patchConstruct(item) as MicromarkConstruct);
      }
      if (
        (construct.name === 'protocolAutolink' || construct.name === 'wwwAutolink') &&
        typeof construct.tokenize === 'function'
      ) {
        return { ...construct, tokenize: wrapAutolinkTokenizer(construct.tokenize) };
      }
      return construct;
    };

    for (let i = 0; i < micromarkExtensions.length; i += 1) {
      const ext = micromarkExtensions[i];
      if (!ext?.text) continue;

      const nextText = { ...ext.text };
      let changed = false;
      for (const key of Object.keys(nextText)) {
        const patched = patchConstruct(nextText[key]);
        if (patched !== nextText[key]) {
          nextText[key] = patched;
          changed = true;
        }
      }
      if (changed) {
        micromarkExtensions[i] = { ...ext, text: nextText };
      }
    }
  }

  // 2. 收集宿主 remark-gfm 注册的裸链 AST transform，用于兜底切分后的片段复判。
  const autolinkTransforms: Array<(tree: MdastNode) => void> = [];
  const fromMarkdownExtensions = data.fromMarkdownExtensions ?? [];
  for (const entry of fromMarkdownExtensions) {
    const items = Array.isArray(entry) ? entry : [entry];
    for (const item of items) {
      if (Array.isArray(item?.transforms)) {
        autolinkTransforms.push(...item.transforms);
      }
    }
  }

  const splitByCjkPunctuation = (value: string): MdastNode[] => {
    const nodes: MdastNode[] = [];
    const pushSegment = (segment: string) => {
      if (!segment) return;
      if (autolinkTransforms.length === 0 || BARE_AUTOLINK_PREFIX_PATTERN.test(segment)) {
        nodes.push({ type: 'text', value: segment });
        return;
      }

      const paragraph: MdastParent = {
        type: 'paragraph',
        children: [{ type: 'text', value: segment }]
      };
      const root: MdastParent = { type: 'root', children: [paragraph] };
      for (const transform of autolinkTransforms) {
        transform(root);
      }
      nodes.push(...paragraph.children);
    };

    let segmentStart = 0;
    for (let i = 0; i < value.length; ) {
      const codePoint = value.codePointAt(i);
      const charLength = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
      const char = value.slice(i, i + charLength);

      if (CJK_PUNCTUATION_PATTERN.test(char)) {
        pushSegment(value.slice(segmentStart, i));
        nodes.push({ type: 'text', value: char });
        segmentStart = i + charLength;
      }
      i += charLength;
    }
    pushSegment(value.slice(segmentStart));

    // 合并相邻纯文本节点，避免产生碎片节点。
    return nodes.reduce<MdastNode[]>((acc, node) => {
      const prev = acc.at(-1);
      if (node.type === 'text' && prev?.type === 'text') {
        (prev as MdastText).value += (node as MdastText).value;
        return acc;
      }
      acc.push(node);
      return acc;
    }, []);
  };

  return (tree: MdastNode) => {
    const visit = (parent: MdastParent) => {
      for (let i = 0; i < parent.children.length; i += 1) {
        const node = parent.children[i];

        if (isLiteralAutolink(node) && CJK_PUNCTUATION_PATTERN.test(node.children[0].value)) {
          const replacement = splitByCjkPunctuation(node.children[0].value);
          parent.children.splice(i, 1, ...replacement);
          i += replacement.length - 1;
          continue;
        }

        if (isParentNode(node)) {
          visit(node);
        }
      }
    };

    if (isParentNode(tree)) {
      visit(tree);
    }
  };
}
