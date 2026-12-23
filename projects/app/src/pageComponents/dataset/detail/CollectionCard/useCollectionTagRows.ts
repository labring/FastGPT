import { useMemo, useState } from 'react';
import { type DatasetTagType } from '@fastgpt/global/core/dataset/type';
import {
  canManageDatasetTag,
  emptyTagRowValue,
  hasUnknownCollectionTagRow,
  isTagRowComplete,
  isUnknownCollectionTagRow,
  type CollectionTagRow
} from './tagForm';

/**
 * 设置标签 / 批量添加共用的表格行状态。
 * 未编辑时跟随 initialRows（设置弹窗等标签定义加载完再灌入已有值）；编辑后锁在 draft 上。
 */
export const useCollectionTagRows = <T extends CollectionTagRow>({
  tags,
  initialRows,
  createRow,
  patchOnTagChange,
  onRowDeleted
}: {
  tags: DatasetTagType[];
  initialRows: T[];
  createRow: () => T;
  patchOnTagChange?: (tagDoc?: DatasetTagType) => Partial<T>;
  onRowDeleted?: () => void;
}) => {
  const [draftRows, setDraftRows] = useState<T[]>();
  const rows = draftRows ?? initialRows;

  const hasUnknownRow = useMemo(() => hasUnknownCollectionTagRow(rows, tags), [rows, tags]);

  const hasIncompleteRow = useMemo(
    () => rows.some((row) => !isTagRowComplete(row, tags)),
    [rows, tags]
  );

  const manageableTagCount = useMemo(() => tags.filter(canManageDatasetTag).length, [tags]);

  const isAddDisabled =
    hasIncompleteRow ||
    hasUnknownRow ||
    manageableTagCount === 0 ||
    rows.length >= manageableTagCount;

  const updateRows = (updater: (current: T[]) => T[]) => {
    setDraftRows((prev) => updater(prev ?? rows));
  };

  const handleAddRow = () => {
    if (isAddDisabled) return;
    updateRows((current) => [...current, createRow()]);
  };

  const handleDeleteRow = (id: string) => {
    const target = rows.find((row) => row.id === id);
    if (!target || isUnknownCollectionTagRow(target, tags)) return;
    updateRows((current) => current.filter((row) => row.id !== id));
    onRowDeleted?.();
  };

  const handleTagChange = (rowId: string, newTagId: string) => {
    const target = rows.find((row) => row.id === rowId);
    if (!target || isUnknownCollectionTagRow(target, tags)) return;
    const tagDoc = tags.find((tag) => String(tag._id) === newTagId);
    if (tagDoc && !canManageDatasetTag(tagDoc)) return;
    updateRows((current) =>
      current.map((row) =>
        row.id === rowId
          ? {
              ...row,
              tagId: newTagId,
              value: emptyTagRowValue(tagDoc?.tagType),
              ...patchOnTagChange?.(tagDoc)
            }
          : row
      )
    );
  };

  const handleValueChange = (rowId: string, value: string | number | string[]) => {
    const target = rows.find((row) => row.id === rowId);
    if (!target || isUnknownCollectionTagRow(target, tags)) return;
    updateRows((current) => current.map((row) => (row.id === rowId ? { ...row, value } : row)));
  };

  return {
    rows,
    hasUnknownRow,
    hasIncompleteRow,
    isAddDisabled,
    updateRows,
    handleAddRow,
    handleDeleteRow,
    handleTagChange,
    handleValueChange
  };
};
