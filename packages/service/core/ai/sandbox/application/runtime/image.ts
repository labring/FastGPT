/**
 * 比较目标 runtime 与实例记录的镜像是否一致。
 *
 * 读侧兼容 4.18.0 早期落库的 `{ repository, tag }` 对象（含 `tag` 内嵌 `@sha256:...` 的历史写法），
 * 避免存量灰度实例或滚动升级期间因旧对象格式误触发重建；新写入统一使用完整字符串。
 */
export const isSandboxRuntimeImageMatched = (
  runtimeImage: string | null | undefined,
  existingImage?: unknown
): boolean => {
  const resolveComparableSandboxImage = (image: unknown): string | undefined => {
    if (typeof image === 'string') {
      return image.trim() || undefined;
    }
    if (typeof image !== 'object' || image === null || !('repository' in image)) {
      return undefined;
    }

    const repository = typeof image.repository === 'string' ? image.repository.trim() : '';
    if (!repository) return undefined;

    const tag = 'tag' in image && typeof image.tag === 'string' ? image.tag.trim() : '';
    // 历史归一化会把纯 digest 写入 `tag: "@sha256:..."`，还原时不能再额外拼接 ":"。
    if (!tag) return repository;
    return tag.startsWith('@') ? `${repository}${tag}` : `${repository}:${tag}`;
  };

  const normalizedRuntimeImage = typeof runtimeImage === 'string' ? runtimeImage.trim() : '';
  if (!normalizedRuntimeImage) return true;

  return resolveComparableSandboxImage(existingImage) === normalizedRuntimeImage;
};
