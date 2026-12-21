/**
 * 格式化性能分析耗时（单位 ms）：
 * - 非有限值或负数返回 '-'
 * - 四舍五入后小于 1000 ms 时保留整数 ms（带千分位）
 * - 达到或超过 1000 ms 时换算为 s，最多保留两位小数并去除末尾多余的 0（带千分位）
 */
export const formatLatencyMs = (ms: number): string => {
  if (!Number.isFinite(ms) || ms < 0) return '-';

  const roundedMs = Math.round(ms);
  if (roundedMs === 0) return '0 ms';
  if (roundedMs < 1000) return `${roundedMs.toLocaleString()} ms`;

  // 直接按 10 ms 单位四舍五入，避免浮点误差（如 1.005）和 999.6ms 渲染成 "1,000 ms"。
  const seconds = Math.round(ms / 10) / 100;
  return `${seconds.toLocaleString()} s`;
};
