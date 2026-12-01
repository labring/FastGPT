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
  enter: (type: string) => unknown;
  exit: (type: string) => unknown;
  consume: (code: number) => void;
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
const FULLWIDTH_LEFT_PAREN = 0xff08; // （
const FULLWIDTH_RIGHT_PAREN = 0xff09; // ）
const LESS_THAN_CODE = 60;
const SLASH_CODE = 47;
const HASH_CODE = 35;
const PROTOCOL_PREFIX_PATTERN = /^https?:\/\//i;
// 在路径中紧跟 `）` 后若出现以下 ASCII 尾随标点，需再向后确认存在 ASCII URL 续段（如 `.pdf`、`?v=1`），
// 避免将句末 `（说明）.` 或 `（说明）.下一步` 吞入 URL。
const TRAILING_ASCII_PUNCT_CODES = new Set([
  33, 34, 38, 39, 41, 42, 44, 46, 58, 59, 63, 93, 95, 126
]);
// 紧跟路径内 `）` 后可直接证明 URL 尚未结束的 ASCII 续段字符（字母数字、`/`、`-`、`%`、`+`、`=`、`@`）。
const isDirectAsciiUrlContinuationCode = (code: number | null) =>
  typeof code === 'number' &&
  ((code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === SLASH_CODE ||
    code === 45 ||
    code === 37 ||
    code === 43 ||
    code === 61 ||
    code === 64);

const isCjkPunctuationCode = (code: number | null) =>
  typeof code === 'number' &&
  code > 0x7f &&
  CJK_PUNCTUATION_PATTERN.test(String.fromCodePoint(code));

const isUrlTerminatorCode = (code: number | null) =>
  code === null ||
  code < 0 ||
  code === 9 ||
  code === 32 ||
  code === 0x3000 ||
  code === LESS_THAN_CODE;

const isPathStartCode = (code: number | null) =>
  code === SLASH_CODE || code === 63 || code === HASH_CODE;

type FullwidthParenMatcherDecision = 'continue' | 'accept' | 'reject';

/**
 * 路径内成对全角括号及后续 URL 续段的单一判定状态机（micromark 前瞻与 AST 兜底共用）。
 *
 * 仅要求括号成对闭合、内部不含空白/换行/`<`，且闭合后紧随明确 URL 续段（如 `.pdf`、`/文档`、`?v=1`、`#概述`）；
 * 括号内部允许破折号、顿号等常见文件名标点（如 `report（修订—终稿）.pdf`），
 * 闭合后若为空白/句末/中文标点/中文正文（如 `docs（见说明）了解更多`）则拒绝，由外层按 CJK 标点断句。
 */
const createFullwidthParenContinuationMatcher = () => {
  let state: 'start' | 'insideParen' | 'afterCloseParen' | 'afterHash' | 'afterTrailingAsciiPunct' =
    'start';
  let depth = 0;

  const step = (code: number | null): FullwidthParenMatcherDecision => {
    if (state === 'start') {
      if (code !== FULLWIDTH_LEFT_PAREN) return 'reject';
      depth = 1;
      state = 'insideParen';
      return 'continue';
    }

    if (state === 'insideParen') {
      if (isUrlTerminatorCode(code)) return 'reject';
      if (code === FULLWIDTH_LEFT_PAREN) {
        depth += 1;
        return 'continue';
      }
      if (code === FULLWIDTH_RIGHT_PAREN) {
        depth -= 1;
        if (depth === 0) {
          state = 'afterCloseParen';
        }
        return 'continue';
      }
      return 'continue';
    }

    if (state === 'afterCloseParen') {
      if (isUrlTerminatorCode(code)) return 'reject';
      // 连续成对括号（如 `report（v1）（终稿）.pdf`）继续向后检验。
      if (code === FULLWIDTH_LEFT_PAREN) {
        depth = 1;
        state = 'insideParen';
        return 'continue';
      }
      if (code === HASH_CODE) {
        state = 'afterHash';
        return 'continue';
      }
      if (isDirectAsciiUrlContinuationCode(code)) return 'accept';
      if (TRAILING_ASCII_PUNCT_CODES.has(code as number)) {
        state = 'afterTrailingAsciiPunct';
        return 'continue';
      }
      return 'reject';
    }

    if (state === 'afterHash') {
      return isUrlTerminatorCode(code) || isCjkPunctuationCode(code) ? 'reject' : 'accept';
    }

    if (isUrlTerminatorCode(code)) return 'reject';
    if (code === HASH_CODE) {
      state = 'afterHash';
      return 'continue';
    }
    if (isDirectAsciiUrlContinuationCode(code)) return 'accept';
    if (TRAILING_ASCII_PUNCT_CODES.has(code as number)) return 'continue';
    return 'reject';
  };

  return {
    step,
    isAtBalancedClose: () => state === 'afterCloseParen'
  };
};

const fullwidthParenPathContinuationConstruct: MicromarkConstruct = {
  name: 'fullwidthParenPathContinuation',
  partial: true,
  tokenize(effects, ok, nok) {
    const matcher = createFullwidthParenContinuationMatcher();

    const scan: MicromarkState = (code) => {
      const decision = matcher.step(code);
      if (decision === 'accept') return ok(code);
      if (decision === 'reject') return nok(code);
      effects.consume(code as number);
      return scan;
    };

    return scan;
  }
};

type AutolinkBoundarySnapshot = {
  openFullwidthParens: number;
  hasEnteredPath: boolean;
  schemeSlashesRemaining: number;
};

type VirtualBoundaryContext = AutolinkBoundarySnapshot & {
  pendingRealCode: number | undefined;
  wrappedStates: WeakSet<MicromarkState>;
};

type WrapAutolinkTokenizerOptions = {
  tokenize: NonNullable<MicromarkConstruct['tokenize']>;
  isProtocolAutolink: boolean;
  sharedContext?: VirtualBoundaryContext;
};

/**
 * 包装 micromark 裸链分词器，使 CJK 标点作为虚拟边界（null）提前终止 URL 扫描。
 *
 * GFM 规范只在空白符处终止裸链扫描且只回溯 ASCII 标点，导致中文标点及其后的
 * Markdown 语法（如 **加粗**、`代码`、[引用](CITE)）被一并吞入链接。
 * 同时对路径内成对全角括号（如 `report（修订—终稿）.pdf`）做前瞻放行，避免误截断合法文件名路径。
 */
const wrapAutolinkTokenizer = ({
  tokenize,
  isProtocolAutolink,
  sharedContext
}: WrapAutolinkTokenizerOptions): NonNullable<MicromarkConstruct['tokenize']> => {
  return function wrappedTokenize(this: unknown, effects, ok, nok) {
    const context: VirtualBoundaryContext = sharedContext ?? {
      pendingRealCode: undefined,
      openFullwidthParens: 0,
      hasEnteredPath: false,
      // `http://` / `https://` 包含两个 `/`，需跳过协议分隔斜杠后再将 `/`/`?`/`#` 视为进入路径。
      schemeSlashesRemaining: isProtocolAutolink ? 2 : 0,
      wrappedStates: new WeakSet()
    };
    let exited = false;

    const captureSnapshot = (): AutolinkBoundarySnapshot => ({
      openFullwidthParens: context.openFullwidthParens,
      hasEnteredPath: context.hasEnteredPath,
      schemeSlashesRemaining: context.schemeSlashesRemaining
    });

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
        if (code === SLASH_CODE && context.schemeSlashesRemaining > 0) {
          context.schemeSlashesRemaining -= 1;
        } else if (context.schemeSlashesRemaining === 0 && isPathStartCode(code)) {
          context.hasEnteredPath = true;
        }

        if (code === FULLWIDTH_LEFT_PAREN && context.hasEnteredPath) {
          if (context.openFullwidthParens > 0) {
            context.openFullwidthParens += 1;
            context.pendingRealCode = undefined;
            const next = state(code);
            return exited ? next : wrapState(next);
          }

          const allowParen: MicromarkState = (realCode) => {
            context.openFullwidthParens += 1;
            context.pendingRealCode = undefined;
            const next = state(realCode);
            return exited ? next : wrapState(next);
          };
          const treatAsBoundary: MicromarkState = (realCode) => {
            context.pendingRealCode = realCode as number;
            const next = state(null);
            return exited ? next : wrapState(next);
          };
          return effects.check(
            fullwidthParenPathContinuationConstruct,
            allowParen,
            treatAsBoundary
          )(code);
        }

        if (code === FULLWIDTH_RIGHT_PAREN && context.openFullwidthParens > 0) {
          context.openFullwidthParens -= 1;
          context.pendingRealCode = undefined;
          const next = state(code);
          return exited ? next : wrapState(next);
        }

        // 已通过前瞻校验的平衡全角括号内部（如 `（修订—终稿）`）不因内部标点截断 URL。
        const shouldBreakAtCjkPunct =
          context.openFullwidthParens === 0 && isCjkPunctuationCode(code);
        const next = shouldBreakAtCjkPunct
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
        return {
          ...construct,
          tokenize: wrapAutolinkTokenizer({
            tokenize: construct.tokenize,
            isProtocolAutolink,
            sharedContext: context
          })
        };
      }
      return construct;
    };

    const wrapRestoringState = (
      state: MicromarkState | undefined,
      snapshot: AutolinkBoundarySnapshot
    ): MicromarkState | undefined => {
      if (typeof state !== 'function') return state;
      const wrappedState = wrapState(state);
      const restoring: MicromarkState = (code) => {
        context.openFullwidthParens = snapshot.openFullwidthParens;
        context.hasEnteredPath = snapshot.hasEnteredPath;
        context.schemeSlashesRemaining = snapshot.schemeSlashesRemaining;
        return wrappedState?.(code);
      };
      context.wrappedStates.add(restoring);
      return restoring;
    };

    const wrappedEffects: MicromarkEffects = {
      ...effects,
      attempt: (construct, ok2, nok2) => {
        const snapshot = captureSnapshot();
        return effects.attempt(
          wrapConstruct(construct),
          wrapState(ok2),
          wrapRestoringState(nok2, snapshot)
        );
      },
      check: (construct, ok2, nok2) => {
        const snapshot = captureSnapshot();
        return effects.check(
          wrapConstruct(construct),
          wrapRestoringState(ok2, snapshot),
          wrapRestoringState(nok2, snapshot)
        );
      }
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

/** 复用统一状态机检查字符串从 startIndex 起是否构成路径内成对全角括号且紧跟实质 URL 续段，返回闭合后的偏移量。 */
const getBalancedFullwidthParenEnd = (value: string, startIndex: number): number | undefined => {
  const matcher = createFullwidthParenContinuationMatcher();
  let cursor = startIndex;
  let closedAt: number | undefined;

  while (cursor <= value.length) {
    const code = cursor < value.length ? (value.codePointAt(cursor) ?? null) : null;
    const decision = matcher.step(code);
    if (decision === 'accept') return closedAt;
    if (decision === 'reject') return undefined;
    cursor += code !== null && code > 0xffff ? 2 : 1;
    if (matcher.isAtBalancedClose()) {
      closedAt = cursor;
    }
  }
  return undefined;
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
 * 1. 分词层（micromark）：拦截 protocolAutolink / wwwAutolink，使 URL 在 CJK 标点前自然闭合，
 *    并对路径内成对全角括号及其续段（如 `report（终稿）.pdf`）做前瞻保留；
 * 2. AST 兜底（fromMarkdown）：对由 mdast-util-gfm-autolink-literal 兜底生成的裸链（如全角括号
 *    后的 www.example.com），按相同规则切分并复用宿主 GFM transform 重新识别有效链接。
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
        return {
          ...construct,
          tokenize: wrapAutolinkTokenizer({
            tokenize: construct.tokenize,
            isProtocolAutolink: construct.name === 'protocolAutolink'
          })
        };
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

  const splitByCjkPunctuation = (value: string): MdastNode[] | undefined => {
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
    let hasEnteredPath = false;
    let schemeSlashesRemaining = PROTOCOL_PREFIX_PATTERN.test(value) ? 2 : 0;
    let didSplit = false;
    for (let i = 0; i < value.length; ) {
      const codePoint = value.codePointAt(i) ?? 0;
      const charLength = codePoint > 0xffff ? 2 : 1;

      if (codePoint === SLASH_CODE && schemeSlashesRemaining > 0) {
        schemeSlashesRemaining -= 1;
      } else if (schemeSlashesRemaining === 0 && isPathStartCode(codePoint)) {
        hasEnteredPath = true;
      }

      if (codePoint === FULLWIDTH_LEFT_PAREN && hasEnteredPath) {
        const balancedEnd = getBalancedFullwidthParenEnd(value, i);
        if (balancedEnd !== undefined) {
          i = balancedEnd;
          continue;
        }
      }

      const char = value.slice(i, i + charLength);
      if (CJK_PUNCTUATION_PATTERN.test(char)) {
        didSplit = true;
        pushSegment(value.slice(segmentStart, i));
        nodes.push({ type: 'text', value: char });
        segmentStart = i + charLength;
        hasEnteredPath = false;
        schemeSlashesRemaining = PROTOCOL_PREFIX_PATTERN.test(value.slice(segmentStart)) ? 2 : 0;
      }
      i += charLength;
    }
    if (!didSplit) return undefined;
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
          if (replacement) {
            parent.children.splice(i, 1, ...replacement);
            i += replacement.length - 1;
          }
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
