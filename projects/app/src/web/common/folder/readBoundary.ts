import { assertResponseObject } from '@/web/common/api/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import {
  FolderAccessModeSchema,
  type FolderAccessMode
} from '@fastgpt/global/common/parentFolder/type';
import type { SourceMemberType } from '@fastgpt/global/support/user/type';

const parseFolderAccessMode = (value: unknown): FolderAccessMode => {
  const parsed = FolderAccessModeSchema.safeParse(value);
  return parsed.success ? parsed.data : 'navigate';
};

/** 归一化包含可选 `folderAccessMode` 字段的路径/集合响应条目，缺省保留无键，未知或显式空值 fail-closed 降级为 `'navigate'`。 */
export const normalizeFolderAccessModeItem = <T extends { folderAccessMode?: FolderAccessMode }>(
  item: T,
  label: string
): T => {
  const validItem = assertResponseObject(item, label);
  return validItem.folderAccessMode !== undefined
    ? {
        ...validItem,
        folderAccessMode: parseFolderAccessMode(validItem.folderAccessMode)
      }
    : validItem;
};

/** 一次性归一化目录列表条目的可选 `folderAccessMode` 与可选 `sourceMember`，避免重复展开并保持缺省无键语义。 */
export const normalizeFolderListItem = <
  T extends {
    folderAccessMode?: FolderAccessMode;
    sourceMember?: { status: SourceMemberType['status'] };
  }
>(
  item: T,
  label: string
): T => {
  const validItem = assertResponseObject(item, `${label} list item`);
  const { folderAccessMode, sourceMember } = validItem;
  if (folderAccessMode === undefined && sourceMember === undefined) {
    return validItem;
  }
  return {
    ...validItem,
    ...(folderAccessMode !== undefined
      ? { folderAccessMode: parseFolderAccessMode(folderAccessMode) }
      : {}),
    ...(sourceMember !== undefined
      ? {
          sourceMember: normalizeSourceMember(sourceMember, `${label} sourceMember`)
        }
      : {})
  };
};
