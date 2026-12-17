import type { APIFileItemReadType } from '@fastgpt/global/core/dataset/apiDataset/type';
import { isKnownApiFileItem } from '@fastgpt/global/core/dataset/apiDataset/utils';

export type ApiCatalogFolderItemType = {
  id: string;
  name: string;
  open: boolean;
  isSelectable: boolean;
  children?: ApiCatalogFolderItemType[];
};

/**
 * 将第三方目录接口条目映射为根目录选择树节点：
 * - 合法的 folder 与带子项的 file（isKnownApiFileItem 为 true）允许展开与选作 basePath；
 * - 未知高版本节点（unknown 或未识别类型）保留只读展示，禁止展开请求子级与选中确认。
 */
export const mapApiCatalogItemsToFolderNodes = (
  items: Pick<APIFileItemReadType, 'id' | 'name' | 'type'>[]
): ApiCatalogFolderItemType[] =>
  items.map((item) => ({
    id: item.id,
    name: item.name,
    open: false,
    isSelectable: isKnownApiFileItem(item)
  }));

/** 在已加载的目录选择树中按 ID 查找节点。 */
const findCatalogNodeById = (
  nodes: ApiCatalogFolderItemType[],
  id: string
): ApiCatalogFolderItemType | undefined => {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.children) {
      const matched = findCatalogNodeById(node.children, id);
      if (matched) return matched;
    }
  }
  return undefined;
};

/**
 * 判断当前选中的目录 ID 是否允许确认写入 basePath：
 * - 已加载到树中的节点必须满足 isSelectable === true；
 * - 尚未展开加载到的既有深层 basePath 允许保留确认，避免破坏已保存配置。
 */
export const canConfirmCatalogSelection = (
  folderList: ApiCatalogFolderItemType[],
  selectedId: string
): boolean => {
  if (!selectedId) return false;
  const matched = findCatalogNodeById(folderList, selectedId);
  return matched ? matched.isSelectable : true;
};
