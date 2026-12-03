import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getFileIcon } from '@fastgpt/global/common/file/icon';
import {
  isChatFileResolvedType,
  normalizeChatFileType
} from '@fastgpt/global/core/chat/file/utils';
import type { InferUrlFileTypeResponse } from '@fastgpt/global/openapi/common/file/api';
import { iconPaths } from '@fastgpt/web/components/common/Icon/constants';
import { isEqual } from 'lodash-es';
import type {
  FileSelectorInputObjectItemType,
  FileSelectorInputItemType,
  FileSelectorInputValueType,
  FileSelectorRenderItemType,
  FileSelectorValueItemType
} from './type';

const isFileObject = (file: FileSelectorInputItemType): file is FileSelectorInputObjectItemType =>
  !!file && typeof file === 'object';

/** 文件名与 URL 输入共用聊天文件归类规则，URL 的 filename 参数也参与推测。 */
export const inferFileSelectorType = (filename?: string): ChatFileTypeEnum =>
  normalizeChatFileType({ filename });

/**
 * 清洗 FileSelector 对外输出的值。
 *
 * 组件内部会保留 rawFile、base64 icon、上传进度、错误等渲染态字段；
 * 对外只允许传递后端可存储的 key/url + name/type，避免 base64 被写入变量或表单值。
 */
export const sanitizeFileSelectValue = (
  value: FileSelectorInputValueType = [],
  retainPreviewUrl = false
): FileSelectorValueItemType[] => {
  if (!Array.isArray(value)) return [];

  return value
    .map<FileSelectorValueItemType | undefined>((file) => {
      if (typeof file === 'string') {
        const trimmedFile = file.trim();
        if (!trimmedFile || trimmedFile.startsWith('data:')) return;

        return {
          url: trimmedFile,
          name: trimmedFile,
          type: inferFileSelectorType(trimmedFile)
        };
      }
      if (!isFileObject(file)) return;

      const key = file.key || undefined;
      const fileUrl = file.url;
      const url = fileUrl && !fileUrl.startsWith('data:') ? fileUrl : undefined;

      if (!key && !url) return;

      const baseFile = {
        name: file.name || file.key || file.url || '',
        type: normalizeChatFileType({
          type: file.type,
          filename: file.name || file.key,
          url
        })
      };

      if (key) {
        return {
          ...baseFile,
          key,
          ...(retainPreviewUrl && url ? { url } : {})
        };
      }

      if (url) {
        return {
          ...baseFile,
          url
        };
      }
    })
    .filter(Boolean) as FileSelectorValueItemType[];
};

export const isFileSelectorUploading = (
  file: Pick<FileSelectorRenderItemType, 'key' | 'url' | 'error' | 'process' | 'status' | 'rawFile'>
) =>
  !file.key &&
  !file.url &&
  !file.error &&
  (!!file.rawFile || file.status === 0 || file.process !== undefined);

export const hasFileSelectorError = (files: Pick<FileSelectorRenderItemType, 'error'>[]) =>
  files.some((file) => !!file.error);

/**
 * 外部表单值刷新时保留仅存在于组件内部的上传态。
 *
 * 待上传/上传失败文件尚无 key/url，不能进入持久化值；父表单因上传计数等状态重渲染时，
 * 仍需保留这些本地项，避免文件在上传完成前从列表中闪烁消失。
 */
export const mergeFileSelectorExternalValue = ({
  currentFiles,
  externalFiles
}: {
  currentFiles: FileSelectorRenderItemType[];
  externalFiles: FileSelectorRenderItemType[];
}) => {
  const localOnlyFiles = currentFiles.filter(
    (file) =>
      !file.key &&
      !file.url &&
      (!!file.rawFile || !!file.error || file.status === 0 || file.process !== undefined)
  );

  return localOnlyFiles.length > 0 ? [...localOnlyFiles, ...externalFiles] : externalFiles;
};

export const isFileSelectorPreviewUrlMissing = <
  T extends Pick<FileSelectorRenderItemType, 'key' | 'url' | 'error'>
>(
  file: T
): file is T & { key: string; url?: undefined; error?: undefined } =>
  !!file.key && !file.url && !file.error;

/** 仅接受内置 SVG 图标名（与 Avatar 同一白名单），防止任意外部路径落入图片加载。 */
const isRegisteredLocalIcon = (icon?: string): icon is string =>
  typeof icon === 'string' && Object.prototype.hasOwnProperty.call(iconPaths, icon);

/**
 * 统一生成预览区图标。
 * 已上传私有图片（有 key 且已获站内授权预览地址）或本地 data:image/ 缩略图直接预览；
 * 其余一律只允许内置 SVG 图标名，避免未校验的外部地址在列表渲染期触发网络请求。
 */
export const getFileSelectorDisplayIcon = (
  file: Pick<FileSelectorRenderItemType, 'type' | 'url' | 'icon' | 'name' | 'key'>
) => {
  const fallbackIcon = getFileIcon(file.name || file.url || file.key);

  if (file.type === ChatFileTypeEnum.image) {
    if (file.key && file.url) return file.url;
    if (file.icon?.startsWith('data:image/') || isRegisteredLocalIcon(file.icon)) {
      return file.icon;
    }
    return getFileIcon(file.name || file.url || file.key, 'image');
  }

  return isRegisteredLocalIcon(file.icon) ? file.icon : fallbackIcon;
};

/**
 * 仅从外链自身的 filename 参数或路径后缀推导展示文件名。
 * 无法本地判断时返回 undefined，由调用方保留通用图标；渲染列表不得访问第三方地址。
 */
export const inferFileSelectorLinkFilename = (url: string): string | undefined => {
  const parsedUrl = (() => {
    try {
      return new URL(url);
    } catch {
      return;
    }
  })();
  if (!parsedUrl || !['http:', 'https:'].includes(parsedUrl.protocol)) return;

  const queryFilename = parsedUrl.searchParams.get('filename')?.trim();
  if (queryFilename) return queryFilename;

  const basename = parsedUrl.pathname.split('/').at(-1) ?? '';
  const filename = (() => {
    try {
      return decodeURIComponent(basename);
    } catch {
      return basename;
    }
  })();
  if (filename.includes('.')) return filename;
};

/**
 * 将服务端探测结果回填到对应外链条目，并重新计算展示图标。
 * 条目已删除、URL 已变化或服务端未识别出明确类型/后缀时返回 undefined，避免无意义重渲染。
 */
export const applyFileSelectorLinkInference = ({
  files,
  id,
  url,
  inferred
}: {
  files: FileSelectorRenderItemType[];
  id: string;
  url: string;
  inferred: InferUrlFileTypeResponse;
}): FileSelectorRenderItemType[] | undefined => {
  const index = files.findIndex((file) => file.id === id && !file.key && file.url === url);
  if (index === -1) return;

  const target = files[index];
  const nextName =
    inferred.filename && inferred.filename.includes('.') ? inferred.filename : target.name;
  const nextType = isChatFileResolvedType(inferred.type)
    ? inferred.type
    : inferFileSelectorType(nextName);

  if (nextName === target.name && nextType === target.type) return;

  const nextIcon = getFileSelectorDisplayIcon({
    type: nextType,
    url: target.url,
    name: nextName,
    key: target.key
  });

  return files.map((file, i) =>
    i === index
      ? {
          ...file,
          name: nextName,
          type: nextType,
          icon: nextIcon
        }
      : file
  );
};

export const isFileSelectorCleanValueEcho = ({
  value,
  cleanedValue,
  lastEmittedValue
}: {
  value: FileSelectorInputValueType;
  cleanedValue: FileSelectorValueItemType[];
  lastEmittedValue?: FileSelectorValueItemType[];
}) => isEqual(cleanedValue, lastEmittedValue) && isEqual(value, cleanedValue);

/**
 * 按当前最新列表的剩余配额合并待上传文件，只接纳不超过上限的条目。
 * 用于异步 FileReader 完成后二次核对配额，避免并发选图突破 maxCount。
 */
export const appendFileSelectorSelectedFiles = ({
  currentFiles,
  selectedFiles,
  maxCount
}: {
  currentFiles: FileSelectorRenderItemType[];
  selectedFiles: FileSelectorRenderItemType[];
  maxCount: number;
}): {
  acceptedFiles: FileSelectorRenderItemType[];
  nextFiles: FileSelectorRenderItemType[];
  exceeded: boolean;
} => {
  const remaining = Math.max(maxCount - currentFiles.length, 0);
  const acceptedFiles = selectedFiles.slice(0, remaining);

  return {
    acceptedFiles,
    nextFiles: acceptedFiles.length > 0 ? [...acceptedFiles, ...currentFiles] : currentFiles,
    exceeded: acceptedFiles.length < selectedFiles.length
  };
};

/**
 * 将待上传文件从“已选中”推进到“上传中”，并返回这批需要真正上传的文件。
 */
export const markFileSelectorUploading = (files: FileSelectorRenderItemType[]) => {
  const uploadingFiles = files.filter((item) => item.status === 0);

  uploadingFiles.forEach((file) => {
    file.status = 1;
    file.process = 0;
    delete file.error;
  });

  return uploadingFiles;
};

/**
 * 按条目 ID 不可变更新上传进度，避免覆盖同列表中其他并发更新（如外链识别回填）。
 */
export const markFileSelectorUploadProgress = ({
  files,
  id,
  process
}: {
  files: FileSelectorRenderItemType[];
  id: string;
  process: number;
}): FileSelectorRenderItemType[] =>
  files.map((item) => (item.id === id ? { ...item, process } : item));

/**
 * 按条目 ID 不可变回填上传成功后的后端 key 与临时预览 URL。
 * 默认 emit 只保留 key，临时调试可保留预览 URL。
 */
export const markFileSelectorUploadSuccess = ({
  files,
  id,
  key,
  url
}: {
  files: FileSelectorRenderItemType[];
  id: string;
  key: string;
  url: string;
}): FileSelectorRenderItemType[] =>
  files.map((item) => {
    if (item.id !== id) return item;
    const { process: _process, ...rest } = item;
    return {
      ...rest,
      key,
      url
    };
  });

/**
 * 按条目 ID 不可变记录上传失败状态，不再继续把该文件当作上传中。
 */
export const markFileSelectorUploadError = ({
  files,
  id,
  error
}: {
  files: FileSelectorRenderItemType[];
  id: string;
  error: string;
}): FileSelectorRenderItemType[] =>
  files.map((item) => {
    if (item.id !== id) return item;
    const { process: _process, ...rest } = item;
    return {
      ...rest,
      error
    };
  });
