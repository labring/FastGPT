/**
 * 归一化并校验 Office / OFD / 嗅探用 ZIP 条目路径：
 * 1. 先将 Windows 反斜杠 `\` 统一为 `/`（配合 `yauzl` 的 `strictFileNames: false` 放行 `word\theme/`、`xl\theme/` 等合法条目）；
 * 2. 显式拒绝空路径、ASCII 控制字符（0x00–0x1f、0x7f）、Windows 盘符前缀、绝对路径、`..` 穿越段及空路径段（如 `//`）；
 * 3. 允许目录条目的单个末尾 `/` 及合法 `./` 相对前缀（如 `./word/document.xml`）。
 *
 * 非法路径返回 `undefined`，由各调用方按自身错误语义拒绝。
 */
export const normalizeZipEntryFileName = (rawFileName: string): string | undefined => {
  if (!rawFileName) return undefined;

  for (let i = 0; i < rawFileName.length; i++) {
    const code = rawFileName.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return undefined;
    }
  }

  const normalized = rawFileName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    return undefined;
  }

  // 目录条目仅允许保留单个末尾 '/'，去掉后再按 '/' 切分校验，确保拒绝 `a//b` 与 `a//`。
  const body = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  if (!body) return undefined;

  const segments = body.split('/');
  for (const segment of segments) {
    if (!segment || segment === '..') {
      return undefined;
    }
  }

  return normalized;
};
