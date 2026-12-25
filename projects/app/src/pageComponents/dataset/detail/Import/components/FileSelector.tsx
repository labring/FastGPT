import MyBox from '@fastgpt/web/components/common/MyBox';
import { useSelectFile } from '@/web/common/file/hooks/useSelectFile';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { Box, type FlexProps } from '@chakra-ui/react';
import { formatFileSize } from '@fastgpt/global/common/file/tools';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useTranslation } from 'next-i18next';
import React, { type DragEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { useFileUploadLimits } from '@/web/common/file/hooks/useFileUploadLimits';
import { useUserStore } from '@/web/support/user/useUserStore';
import type { ImportSourceItemType } from '@/web/core/dataset/type';

export type SelectFileItemType = {
  fileId: string;
  folderPath: string;
  file: File;
};

const FileSelector = ({
  fileType,
  selectFiles,
  onSelectFiles,
  maxCount: maxCountOverride,
  maxSizeMB: maxSizeMBOverride,
  ...props
}: {
  fileType: string;
  selectFiles: ImportSourceItemType[];
  onSelectFiles: (e: SelectFileItemType[]) => any;
  /** 可选的独立限额（传入时直接生效，如音视频单次数量与单文件体积上限）。 */
  maxCount?: number;
  maxSizeMB?: number;
} & FlexProps) => {
  const { t } = useTranslation();

  const { toast } = useToast();
  const { maxUploadFileSize, maxUploadFileCount } = useFileUploadLimits();
  const teamPlanStatus = useUserStore((s) => s.teamPlanStatus);

  const [teamPlanLoadComplete, setTeamPlanLoadComplete] = useState(
    () => !!useUserStore.getState().teamPlanStatus
  );

  // 已有套餐直接就绪；本地状态只记录异步加载完成，避免 effect 再触发一次渲染。
  const teamPlanReady = !!teamPlanStatus || teamPlanLoadComplete;

  useEffect(() => {
    if (teamPlanStatus) return;
    let cancelled = false;
    useUserStore
      .getState()
      .initTeamPlanStatus()
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setTeamPlanLoadComplete(true);
      });
    return () => {
      cancelled = true;
    };
  }, [teamPlanStatus]);

  const maxCount =
    typeof maxCountOverride === 'number' && maxCountOverride > 0
      ? maxCountOverride
      : maxUploadFileCount;
  // 文件大小限制（bytes）：独立传入 maxSizeMB 时直接生效；否则与 presignDatasetFilePostUrl / 代理上传 JWT 一致，须等套餐拉取后再算。
  const maxSize = useMemo(() => {
    if (typeof maxSizeMBOverride === 'number' && maxSizeMBOverride > 0) {
      return maxSizeMBOverride * 1024 * 1024;
    }
    if (!teamPlanReady) return null;
    return maxUploadFileSize * 1024 * 1024;
  }, [teamPlanReady, maxUploadFileSize, maxSizeMBOverride]);

  const { File, onOpen } = useSelectFile({
    fileType,
    multiple: true,
    maxCount
  });
  const [isDragging, setIsDragging] = useState(false);
  const isMaxSelected = useMemo(
    () => selectFiles.length >= maxCount,
    [maxCount, selectFiles.length]
  );

  const filterTypeReg = new RegExp(
    `(${fileType
      .split(',')
      .map((item) => item.trim())
      .join('|')})$`,
    'i'
  );

  const selectFileCallback = useCallback(
    (files: SelectFileItemType[]) => {
      // 前置过滤 0 字节空文件，避免落到预签名接口被 Zod size>0 拦截成泛化的「数据校验失败」。
      const nonEmptyFiles = files.filter((item) => item.file.size > 0);
      if (nonEmptyFiles.length < files.length) {
        toast({
          status: 'warning',
          title: t('file:some_file_empty')
        });
      }
      if (nonEmptyFiles.length === 0) {
        return;
      }

      let validFiles = nonEmptyFiles;
      if (selectFiles.length + validFiles.length > maxCount) {
        validFiles = validFiles.slice(0, Math.max(maxCount - selectFiles.length, 0));
        toast({
          status: 'warning',
          title: t('file:some_file_count_exceeds_limit', { maxCount })
        });
      }
      if (validFiles.length === 0) {
        return;
      }
      // size check
      if (maxSize === null || maxSize === undefined) {
        return onSelectFiles(validFiles);
      }
      const filterFiles = validFiles.filter((item) => item.file.size <= maxSize);

      if (filterFiles.length < validFiles.length) {
        toast({
          status: 'warning',
          title: t('file:some_file_size_exceeds_limit', { maxSize: formatFileSize(maxSize) })
        });
      }

      if (filterFiles.length === 0) {
        return;
      }

      return onSelectFiles(filterFiles);
    },
    [t, maxCount, maxSize, onSelectFiles, selectFiles.length, toast]
  );

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);

    const items = e.dataTransfer.items;
    const fileList: SelectFileItemType[] = [];

    const firstEntry = items[0].webkitGetAsEntry();

    if (firstEntry?.isDirectory && items.length === 1) {
      {
        const readFile = (entry: any) => {
          return new Promise((resolve) => {
            entry.file((file: File) => {
              const folderPath = (entry.fullPath || '').split('/').slice(2, -1).join('/');

              if (filterTypeReg.test(file.name)) {
                fileList.push({
                  fileId: getNanoid(),
                  folderPath,
                  file
                });
              }
              resolve(file);
            });
          });
        };
        const traverseFileTree = (dirReader: any) => {
          return new Promise((resolve) => {
            let fileNum = 0;
            dirReader.readEntries(async (entries: any[]) => {
              for await (const entry of entries) {
                if (entry.isFile) {
                  await readFile(entry);
                  fileNum++;
                } else if (entry.isDirectory) {
                  await traverseFileTree(entry.createReader());
                }
              }

              // chrome: readEntries will return 100 entries at most
              if (fileNum === 100) {
                await traverseFileTree(dirReader);
              }
              resolve('');
            });
          });
        };

        for await (const item of items) {
          const entry = item.webkitGetAsEntry();
          if (entry) {
            if (entry.isFile) {
              await readFile(entry);
            } else if (entry.isDirectory) {
              await traverseFileTree((entry as FileSystemDirectoryEntry).createReader());
            }
          }
        }
      }
    } else if (firstEntry?.isFile) {
      const files = Array.from(e.dataTransfer.files);

      fileList.push(
        ...files
          .filter((item) => filterTypeReg.test(item.name))
          .map((file) => ({
            fileId: getNanoid(),
            folderPath: '',
            file
          }))
      );
    } else {
      return toast({
        title: t('file:upload_error_description'),
        status: 'error'
      });
    }

    selectFileCallback(fileList);
  };

  return (
    <MyBox
      display={'flex'}
      flexDirection={'column'}
      alignItems={'center'}
      justifyContent={'center'}
      textAlign={'center'}
      px={3}
      py={[4, 7]}
      borderWidth={'1.5px'}
      borderStyle={'dashed'}
      borderRadius={'md'}
      {...(isMaxSelected || maxSize === null || maxSize === undefined
        ? {}
        : {
            cursor: 'pointer',
            _hover: {
              bg: 'primary.50',
              borderColor: 'primary.600'
            },
            borderColor: isDragging ? 'primary.600' : 'borderColor.high',
            onDragEnter: handleDragEnter,
            onDragOver: (e) => e.preventDefault(),
            onDragLeave: handleDragLeave,
            onDrop: handleDrop,
            onClick: onOpen
          })}
      {...props}
    >
      <MyIcon name={'common/uploadFileFill'} w={'32px'} />
      {isMaxSelected ? (
        <>
          <Box color={'myGray.500'} fontSize={'xs'}>
            {t('file:reached_max_file_count')}
          </Box>
        </>
      ) : maxSize === null || maxSize === undefined ? (
        <>
          <Box fontWeight={'bold'}>{t('common:Loading')}</Box>
          <Box color={'myGray.500'} fontSize={'xs'}>
            {t('file:support_file_type', { fileType })}
          </Box>
        </>
      ) : (
        <>
          <Box fontWeight={'bold'}>
            {isDragging
              ? t('file:release_the_mouse_to_upload_the_file')
              : t('file:select_and_drag_file_tip')}
          </Box>
          {/* file type */}
          <Box color={'myGray.500'} fontSize={'xs'}>
            {t('file:support_file_type', { fileType })}
          </Box>
          <Box color={'myGray.500'} fontSize={'xs'}>
            {t('common:n_max_upload_file_limit', {
              count: maxCount,
              size: formatFileSize(maxSize)
            })}
          </Box>

          <File
            onSelect={(files) =>
              selectFileCallback(
                files.map((file) => ({
                  fileId: getNanoid(),
                  folderPath: '',
                  file
                }))
              )
            }
          />
        </>
      )}
    </MyBox>
  );
};

export default React.memo(FileSelector);
