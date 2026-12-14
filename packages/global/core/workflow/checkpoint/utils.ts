/**
 * 编码稀疏边状态映射的唯一键，避免与 handleId 中的 `:` / `->` / `|` 冲突；
 * 缺省 `'waiting'` 不落库，仅保存 `'active'` / `'skipped'`。
 */
export const encodeEdgeStateKey = (edge: {
  source: string;
  sourceHandle: string;
  target: string;
  targetHandle: string;
}): string =>
  `${encodeURIComponent(edge.source)}|${encodeURIComponent(edge.sourceHandle)}|${encodeURIComponent(edge.target)}|${encodeURIComponent(edge.targetHandle)}`;

/**
 * 编码单个作用域路径段，保证 `${scopePath}/${segment}` 前缀匹配不会与节点 ID（如 `node1` / `node10`）冲突。
 */
export const encodeScopeSegment = (segment: string): string => encodeURIComponent(segment);
