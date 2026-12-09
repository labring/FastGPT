import type { SandboxImageStoredForm } from './type';

/**
 * 将标准单字符串或 4.18.0 早期落库的 `{ repository, tag }` 镜像值归一化为字符串。
 *
 * 供 DAL 读契约归一化、运行期镜像比对与运维只读展示复用，避免存量灰度实例在读侧因旧对象格式报错或误判。
 */
export const resolveSandboxImage = (image: unknown): string | undefined => {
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

/**
 * `resolveSandboxImage` 的精确逆映射：列出所有经 `resolveSandboxImage` 还原后等于目标镜像的存储形态
 * （标准字符串、按每个 `:` / `@` 拆分的 `{ repository, tag }`，以及无 tag 的 `{ repository }`）。
 *
 * 供 Mongo 总览聚合与列表旧镜像筛选共用，保证查询口径与 DTO 展示 100% 一致，无需解析启发式。
 */
export const getSandboxImageStoredForms = (
  image: string | null | undefined
): SandboxImageStoredForm[] => {
  const normalized = typeof image === 'string' ? image.trim() : '';
  if (!normalized) return [];

  const forms: SandboxImageStoredForm[] = [normalized];
  const seenPairs = new Set<string>();

  const pushPair = (repository: string, tag?: string) => {
    const pair = tag ? { repository, tag } : { repository };
    if (resolveSandboxImage(pair) !== normalized) return;
    const key = `${repository}\0${tag ?? ''}`;
    if (seenPairs.has(key)) return;
    seenPairs.add(key);
    forms.push(pair);
  };

  for (let i = 1; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === ':') {
      const repository = normalized.slice(0, i).trim();
      const tag = normalized.slice(i + 1).trim();
      if (repository && tag) {
        pushPair(repository, tag);
      }
    } else if (ch === '@') {
      const repository = normalized.slice(0, i).trim();
      const tag = normalized.slice(i).trim();
      if (repository && tag) {
        pushPair(repository, tag);
      }
    }
  }

  pushPair(normalized);
  return forms;
};

/** 比较目标 runtime 与实例记录的镜像是否一致。 */
export const isSandboxRuntimeImageMatched = (
  runtimeImage: string | null | undefined,
  existingImage?: unknown
): boolean => {
  const normalizedRuntimeImage = typeof runtimeImage === 'string' ? runtimeImage.trim() : '';
  if (!normalizedRuntimeImage) return true;

  return resolveSandboxImage(existingImage) === normalizedRuntimeImage;
};
