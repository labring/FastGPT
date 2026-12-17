import { assertResponseObject } from '@/web/common/api/readBoundary';
import {
  FolderAccessModeSchema,
  type FolderAccessMode
} from '@fastgpt/global/common/parentFolder/type';

/** 归一化可选目录访问模式：缺省保留 `undefined`，任何显式未知或空值 fail-closed 降级为最小权限 `'navigate'`。 */
export const normalizeOptionalFolderAccessMode = (value: unknown): FolderAccessMode | undefined => {
  if (value === undefined) return undefined;
  const parsed = FolderAccessModeSchema.safeParse(value);
  return parsed.success ? parsed.data : 'navigate';
};

/** 归一化包含可选 `folderAccessMode` 字段的列表/路径响应条目。 */
export const normalizeFolderAccessModeItem = <T extends { folderAccessMode?: FolderAccessMode }>(
  item: T,
  label: string
): T => {
  const validItem = assertResponseObject(item, label);
  return validItem.folderAccessMode !== undefined
    ? {
        ...validItem,
        folderAccessMode: normalizeOptionalFolderAccessMode(validItem.folderAccessMode)
      }
    : validItem;
};
