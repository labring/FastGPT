import type { Processor } from 'unified';

type MicromarkToken = {
  type: string;
  [key: string]: unknown;
};
type MicromarkState = (code: number | null) => MicromarkState | undefined;
type MicromarkEffects = {
  enter: (type: string) => MicromarkToken;
  exit: (type: string) => MicromarkToken;
  consume: (code: number) => void;
  [key: string]: unknown;
};
type MicromarkConstruct = {
  name?: string;
  resolve?: (...args: unknown[]) => unknown;
  tokenize?: (
    this: unknown,
    effects: MicromarkEffects,
    ok: MicromarkState,
    nok: MicromarkState
  ) => MicromarkState;
  [key: string]: unknown;
};
type MicromarkConstructValue = MicromarkConstruct | MicromarkConstruct[] | null | undefined;
type MicromarkExtension = {
  text?: Record<string, MicromarkConstructValue>;
  [key: string]: unknown;
};
type FromMarkdownNode = {
  type?: string;
  data?: {
    hProperties?: {
      className?: unknown;
    };
  };
};
type FromMarkdownCompileContext = {
  stack: FromMarkdownNode[];
  sliceSerialize: (token: MicromarkToken) => string;
};
type FromMarkdownExtension = {
  exit?: Record<string, (this: FromMarkdownCompileContext, token: MicromarkToken) => void>;
};
type ProcessorData = {
  micromarkExtensions?: MicromarkExtension[];
  fromMarkdownExtensions?: FromMarkdownExtension[];
};

/** 标记由隐式单 `$` 产生的行内公式节点，供 rehypeSafeKatex 在 KaTeX 失败时还原为原始纯文本。 */
export const SINGLE_DOLLAR_MATH_CLASS = 'math-single-dollar';

const DOLLAR_CODE = 36;
const BACKSLASH_CODE = 92;
const OPEN_PAREN_CODE = 40;
const CLOSE_PAREN_CODE = 41;
const SPACE_CODE = 32;

const isAsciiDigit = (code: number | null) => typeof code === 'number' && code >= 48 && code <= 57;

// micromark 用负码点表示制表符、虚拟空格与换行（-1..-5），32 为 ASCII 空格，0x3000 为全角空格。
const isMathBoundaryWhitespace = (code: number | null) =>
  typeof code === 'number' && (code < 0 || code === 9 || code === 32 || code === 0x3000);

const isLineEndingCode = (code: number | null) => typeof code === 'number' && code < -2;

/**
 * 原生 micromark 分词器：将显式 LaTeX 行内公式 `\(...\)` 解析为与 remark-math 同构的 `mathText` token。
 *
 * 与原生 `$...$` 分离后：
 * - 显式定界符无歧义，不受单 `$` 货币规则影响（如 `将数值 \(x+1\)100 次代入`、`\( x + y \)` 正常渲染）；
 * - 复用 mdast-util-math 的 `mathText` / `mathTextSequence` / `mathTextData` 编译链路，无需额外依赖；
 * - 仅匹配同一物理行内的闭合定界符，遇换行或未闭合时回滚交还 CommonMark 默认转义，防止未闭合 `\(` 吞掉下一行内容；
 * - 代码块与行内代码内不会触发。
 */
const latexParenMathConstruct: MicromarkConstruct = {
  name: 'latexParenMath',
  tokenize(effects, ok, nok) {
    let hasData = false;
    let closeToken: MicromarkToken | undefined;

    const start: MicromarkState = (code) => {
      if (code !== BACKSLASH_CODE) return nok(code);
      effects.enter('mathText');
      effects.enter('mathTextSequence');
      effects.consume(code);
      return openParen;
    };

    const openParen: MicromarkState = (code) => {
      if (code !== OPEN_PAREN_CODE) return nok(code);
      effects.consume(code);
      effects.exit('mathTextSequence');
      return between;
    };

    const between: MicromarkState = (code) => {
      if (code === null || isLineEndingCode(code)) return nok(code);

      if (code === BACKSLASH_CODE) {
        closeToken = effects.enter('mathTextSequence');
        effects.consume(code);
        return afterBackslash;
      }

      if (code === SPACE_CODE) {
        effects.enter('space');
        effects.consume(code);
        effects.exit('space');
        return between;
      }

      effects.enter('mathTextData');
      hasData = true;
      effects.consume(code);
      return data;
    };

    const data: MicromarkState = (code) => {
      if (code === null || isLineEndingCode(code)) return nok(code);
      if (code === SPACE_CODE || code === BACKSLASH_CODE) {
        effects.exit('mathTextData');
        return between(code);
      }
      effects.consume(code);
      return data;
    };

    const afterBackslash: MicromarkState = (code) => {
      if (code === CLOSE_PAREN_CODE) {
        if (!hasData) return nok(code);
        effects.consume(code);
        effects.exit('mathTextSequence');
        effects.exit('mathText');
        return ok;
      }

      if (code === null || isLineEndingCode(code)) return nok(code);

      // 并非闭合符 `\)`：将已消费的 `\` 转为公式正文，避免 `\\)` 或 `\alpha` 被误截断。
      if (closeToken) {
        closeToken.type = 'mathTextData';
        closeToken = undefined;
      }
      hasData = true;

      if (code === SPACE_CODE) {
        effects.exit('mathTextData');
        return between(code);
      }

      effects.consume(code);
      return data;
    };

    return start;
  }
};

/**
 * 包装 remark-math 的 mathText 分词器，按 Pandoc tex_math_dollars 规范收紧原生单 `$` 行内公式边界：
 * 1. 开 `$` 后紧跟空白（如 `$ 10`）不视为公式；
 * 2. 闭 `$` 前紧跟空白（如 `$10 到 $20`、`$HOME 和 $PATH`）不视为公式；
 * 3. 闭 `$` 后紧跟数字（如 `$10-$20`、`成本$10，售价$20`）不视为公式；
 * 4. 单 `$` 仅允许同行闭合，遇换行立即回滚（与显式 `\(...\)` 一致），防止未闭合 `$` 跨行吞并后续内容；
 * 5. 拒绝时直接回滚（nok），保证同行或后续行的真实公式（如 `售价 $10，公式 $x+1$`）仍可正常解析；
 * 6. 双 `$$...$$` 规则保持原样不受影响。
 */
const wrapMathTextTokenizer = (
  tokenize: NonNullable<MicromarkConstruct['tokenize']>
): NonNullable<MicromarkConstruct['tokenize']> => {
  return function wrappedMathTextTokenize(this: unknown, effects, ok, nok) {
    let openCount = 0;
    let inOpening = true;
    let lastCode: number | null = null;
    let codeBeforeClosingDollar: number | null = null;
    let closeDollarRunLength = 0;
    let exited = false;

    const wrappedOk: MicromarkState = (code) => {
      exited = true;
      if (
        openCount === 1 &&
        (isMathBoundaryWhitespace(codeBeforeClosingDollar) || isAsciiDigit(code))
      ) {
        return nok(code);
      }
      return ok(code);
    };

    const wrappedNok: MicromarkState = (code) => {
      exited = true;
      return nok(code);
    };

    const wrapState = (state?: MicromarkState): MicromarkState | undefined => {
      if (exited || typeof state !== 'function') return state;
      return (code) => {
        if (inOpening) {
          if (code === DOLLAR_CODE) {
            openCount += 1;
          } else {
            inOpening = false;
            if (openCount === 1 && isMathBoundaryWhitespace(code)) {
              exited = true;
              return nok(code);
            }
            lastCode = code;
          }
        } else if (openCount === 1) {
          if (code === DOLLAR_CODE) {
            if (closeDollarRunLength === 0) {
              codeBeforeClosingDollar = lastCode;
            } else {
              lastCode = DOLLAR_CODE;
            }
            closeDollarRunLength += 1;
          } else {
            // 当 closeDollarRunLength === 1 时，当前 code 是闭合 `$` 后的 lookahead 字符（可能是行尾换行），
            // 需放行给内部 sequenceClose 完成闭合；其余情况遇换行立即回滚，禁止单 `$` 跨行配对。
            if (closeDollarRunLength !== 1 && isLineEndingCode(code)) {
              exited = true;
              return nok(code);
            }
            lastCode = code;
            closeDollarRunLength = 0;
          }
        }

        const next = state(code);
        return exited ? next : wrapState(next);
      };
    };

    return wrapState(tokenize.call(this, effects, wrappedOk, wrappedNok)) as MicromarkState;
  };
};

/**
 * Remark 插件：原生解析显式 `\(...\)` 行内公式，并对有歧义的原生单 `$` 施加 Pandoc 货币/变量防误判边界。
 * 必须注册在 remark-math 之后。
 */
export function remarkSafeSingleDollarMath(this: Processor) {
  const data = this.data() as ProcessorData;
  const extensions = data.micromarkExtensions;
  if (!Array.isArray(extensions)) return;

  let mathTextResolve: MicromarkConstruct['resolve'];
  let foundMathText = false;

  const patchConstruct = (construct: MicromarkConstructValue): MicromarkConstructValue => {
    if (construct === null || construct === undefined) return construct;
    if (Array.isArray(construct)) {
      return construct.map((item) => patchConstruct(item) as MicromarkConstruct);
    }
    if (construct.name === 'mathText' && typeof construct.tokenize === 'function') {
      foundMathText = true;
      mathTextResolve = construct.resolve;
      return { ...construct, tokenize: wrapMathTextTokenizer(construct.tokenize) };
    }
    return construct;
  };

  for (let i = 0; i < extensions.length; i += 1) {
    const ext = extensions[i];
    if (!ext?.text || ext.text[DOLLAR_CODE] === undefined) continue;

    const patched = patchConstruct(ext.text[DOLLAR_CODE]);
    if (patched !== ext.text[DOLLAR_CODE]) {
      extensions[i] = {
        ...ext,
        text: { ...ext.text, [DOLLAR_CODE]: patched }
      };
    }
  }

  if (!foundMathText) return;

  // 注册显式 `\(...\)` 行内公式分词器，复用 remark-math 的 resolve 逻辑保留公式内空格与外侧 padding 裁剪。
  extensions.push({
    text: {
      [BACKSLASH_CODE]: {
        ...latexParenMathConstruct,
        ...(mathTextResolve ? { resolve: mathTextResolve } : {})
      }
    }
  });

  // 为单 `$` 产生的 inlineMath 附加来源类标记，供 rehypeSafeKatex 区分隐式单 `$` 与显式公式定界符。
  if (!Array.isArray(data.fromMarkdownExtensions)) {
    data.fromMarkdownExtensions = [];
  }
  data.fromMarkdownExtensions.push({
    exit: {
      mathTextSequence(token) {
        if (this.sliceSerialize(token) !== '$') return;
        for (let i = this.stack.length - 1; i >= 0; i -= 1) {
          const node = this.stack[i];
          if (node?.type === 'inlineMath') {
            const className = node.data?.hProperties?.className;
            if (Array.isArray(className) && !className.includes(SINGLE_DOLLAR_MATH_CLASS)) {
              className.push(SINGLE_DOLLAR_MATH_CLASS);
            }
            break;
          }
        }
      }
    }
  });
}
