import type { Processor } from 'unified';

type MicromarkState = (code: number | null) => MicromarkState | undefined;
type MicromarkConstruct = {
  name?: string;
  tokenize?: (
    this: unknown,
    effects: unknown,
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
type ProcessorData = {
  micromarkExtensions?: MicromarkExtension[];
};

const DOLLAR_CODE = 36;

const isAsciiDigit = (code: number | null) => typeof code === 'number' && code >= 48 && code <= 57;

// micromark 用负码点表示制表符、虚拟空格与换行（-1..-5），32 为 ASCII 空格，0x3000 为全角空格。
const isMathBoundaryWhitespace = (code: number | null) =>
  typeof code === 'number' && (code < 0 || code === 9 || code === 32 || code === 0x3000);

/**
 * 包装 remark-math 的 mathText 分词器，按 Pandoc tex_math_dollars 规范收紧单 `$` 行内公式边界：
 * 1. 开 `$` 后紧跟空白（如 `$ 10`）不视为公式；
 * 2. 闭 `$` 前紧跟空白（如 `$10 到 $20`、`$HOME 和 $PATH`）不视为公式；
 * 3. 闭 `$` 后紧跟数字（如 `$10-$20`、`成本$10，售价$20`）不视为公式；
 * 4. 拒绝时直接回滚（nok），保证同行后续真实公式（如 `售价 $10，公式 $x+1$`）仍可正常解析；
 * 5. 双 `$$...$$` 规则保持原样不受影响。
 */
const wrapMathTextTokenizer = (
  tokenize: NonNullable<MicromarkConstruct['tokenize']>
): NonNullable<MicromarkConstruct['tokenize']> => {
  return function wrappedMathTextTokenize(this: unknown, effects, ok, nok) {
    let openCount = 0;
    let inOpening = true;
    let lastCode: number | null = null;
    let codeBeforeClosingDollar: number | null = null;
    let inDollarRun = false;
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
            if (!inDollarRun) {
              codeBeforeClosingDollar = lastCode;
              inDollarRun = true;
            } else {
              lastCode = DOLLAR_CODE;
            }
          } else {
            lastCode = code;
            inDollarRun = false;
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
 * Remark 插件：保留合法单 `$` 行内数学公式兼容性的同时，阻止常见货币与环境变量被误判为 LaTeX。
 * 必须注册在 remark-math 之后。
 */
export function remarkSafeSingleDollarMath(this: Processor) {
  const data = this.data() as ProcessorData;
  const extensions = data.micromarkExtensions;
  if (!Array.isArray(extensions)) return;

  const patchConstruct = (construct: MicromarkConstructValue): MicromarkConstructValue => {
    if (construct === null || construct === undefined) return construct;
    if (Array.isArray(construct)) {
      return construct.map((item) => patchConstruct(item) as MicromarkConstruct);
    }
    if (construct.name === 'mathText' && typeof construct.tokenize === 'function') {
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
}
