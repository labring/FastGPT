export const getErrText = (err: any, def = ''): any => {
  const msg: string =
    typeof err === 'string'
      ? err || def
      : err?.response?.data?.message ||
        err?.response?.message ||
        err?.message ||
        err?.response?.data?.msg ||
        err?.response?.msg ||
        err?.msg ||
        err?.error ||
        def;

  // Axios special
  if (err?.errors && Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors[0].message;
  }

  // msg && console.log('error =>', msg);
  return msg;
};

/**
 * 将 JSON 文本中的 U+2028 / U+2029 转义为 Unicode 转义序列。
 * JSON.stringify 不转义这两个字符，而 Node.js readline 会将其视为换行符截断单行 JSONL 消息，
 * 导致子进程收到残缺 JSON 并报 "Invalid JSON input"。
 */
export const escapeJsonLineSeparators = (jsonText: string): string =>
  jsonText.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/** 序列化为可安全穿过 Node.js readline 的单行 JSONL 消息（含末尾换行符）。 */
export const serializeJsonLine = (value: unknown): string =>
  escapeJsonLineSeparators(JSON.stringify(value)) + '\n';
