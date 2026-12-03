import { useMemo } from 'react';
import type { FileSelectorRenderItemType } from './type';
import { inferFileSelectorLinkFilename } from './utils';
import { getFileIcon } from '@fastgpt/global/common/file/icon';

/**
 * 仅从 URL 已有信息补齐外链图标；未知文件名保留调用方的通用图标。
 * 图标完全派生自当前文件列表，不发起网络请求，也不改写文件类型或触发 onChange。
 */
export const useFileSelectorLinkIcons = (files: FileSelectorRenderItemType[]) =>
  useMemo(
    () =>
      new Map(
        files.flatMap((file) => {
          if (file.key || !file.url) return [];
          const filename = inferFileSelectorLinkFilename(file.url);
          if (!filename) return [];
          return [[file.id, { url: file.url, icon: getFileIcon(filename) }] as const];
        })
      ),
    [files]
  );
