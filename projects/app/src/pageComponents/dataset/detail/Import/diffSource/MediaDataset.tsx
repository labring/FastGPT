import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Flex, Text } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useRouter } from 'next/router';
import { useContextSelector } from 'use-context-selector';
import { audioFileType, videoFileType } from '@fastgpt/global/common/file/constants';
import {
  DATASET_MEDIA_INLINE_MAX_UPLOAD_FILE_SIZE_MB,
  getDatasetMediaUploadLimits
} from '@fastgpt/global/common/file/limit';
import { getFileIcon } from '@fastgpt/global/common/file/icon';
import { formatFileSize } from '@fastgpt/global/common/file/tools';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  DatasetCollectionTypeEnum,
  DatasetTypeEnum,
  ImportDataSourceEnum
} from '@fastgpt/global/core/dataset/constants';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { S3FileUploader } from '@fastgpt/web/common/file/uploader';
import { getUploadDatasetFilePresignedUrl } from '@/web/core/dataset/api/file';
import { postCreateDatasetMediaCollection } from '@/web/core/dataset/api/collection';
import { DatasetPageContext } from '@/web/core/dataset/context/datasetPageContext';
import type { ImportSourceItemType } from '@/web/core/dataset/type';
import { TabEnum } from '../../NavBar';
import { DatasetImportContext } from '../Context';
import FileSelector, { type SelectFileItemType } from '../components/FileSelector';
import { RenderUploadFiles } from '../components/RenderFiles';

const MediaDataset = () => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const router = useRouter();

  const importSource = useContextSelector(DatasetImportContext, (v) => v.importSource);
  const parentId = useContextSelector(DatasetImportContext, (v) => v.parentId);
  const datasetId = useContextSelector(DatasetPageContext, (v) => v.datasetId);
  const datasetDetail = useContextSelector(DatasetPageContext, (v) => v.datasetDetail);
  const { feConfigs } = useSystemStore();

  const isAudio = importSource === ImportDataSourceEnum.audioDataset;
  const mediaType = isAudio ? 'audio' : 'video';
  const collectionType = isAudio
    ? DatasetCollectionTypeEnum.audio
    : DatasetCollectionTypeEnum.video;
  const fileType = isAudio ? audioFileType : videoFileType;

  const isInlineBase64Mode = Boolean(feConfigs?.datasetMediaInlineBase64);
  const mediaUploadLimits = useMemo(
    () => getDatasetMediaUploadLimits(mediaType, { inlineBase64: isInlineBase64Mode }),
    [isInlineBase64Mode, mediaType]
  );

  const activeMediaModel = isAudio ? datasetDetail.audioModel : datasetDetail.videoModel;
  const isMediaImportAvailable =
    Boolean(feConfigs?.isPlus) &&
    datasetDetail.type === DatasetTypeEnum.dataset &&
    Boolean(activeMediaModel?.modelId) &&
    activeMediaModel?.isActive !== false;

  const [selectFiles, setSelectFiles] = useState<ImportSourceItemType[]>([]);
  const uploadControllers = useRef<Map<string, AbortController>>(new Map());

  useEffect(() => {
    const controllers = uploadControllers.current;
    return () => {
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
    };
  }, []);

  // 已上传至 S3 的文件即使上次建集失败也可直接重提交，无需删除重传大文件。
  const readyFiles = useMemo(
    () => selectFiles.filter((item) => Boolean(item.dbFileId) && !item.isUploading),
    [selectFiles]
  );
  const hasUploading = useMemo(() => selectFiles.some((item) => item.isUploading), [selectFiles]);

  const onSelectFiles = async (files: SelectFileItemType[]) => {
    if (files.length === 0) return;

    setSelectFiles((state) => [
      ...state,
      ...files.map<ImportSourceItemType>(({ fileId, file }) => ({
        id: fileId,
        createStatus: 'waiting',
        file,
        sourceName: file.name,
        sourceSize: formatFileSize(file.size),
        icon: getFileIcon(file.name, isAudio ? 'file/fill/audio' : 'file/fill/video'),
        isUploading: true,
        uploadedFileRate: 0
      }))
    ]);

    await Promise.all(
      files.map(async ({ fileId, file }) => {
        const controller = new AbortController();
        uploadControllers.current.set(fileId, controller);

        try {
          const uploadResult = await getUploadDatasetFilePresignedUrl(
            {
              filename: file.name,
              datasetId,
              size: file.size,
              fileCategory: mediaType
            },
            {
              cancelToken: controller
            }
          );

          const updateProgress = (loaded: number, total: number) => {
            if (!total) return;
            const percent = Math.min(100, Math.round((loaded / total) * 100));
            setSelectFiles((state) =>
              state.map((item) =>
                item.id === fileId
                  ? {
                      ...item,
                      uploadedFileRate: Math.max(item.uploadedFileRate ?? 0, percent)
                    }
                  : item
              )
            );
          };

          const uploader = new S3FileUploader({
            ...uploadResult,
            file,
            signal: controller.signal,
            onProgress: updateProgress,
            t
          });
          if (controller.signal.aborted) {
            await uploader.abort();
            return;
          }
          await uploader.upload();

          setSelectFiles((state) =>
            state.map((item) =>
              item.id === fileId
                ? {
                    ...item,
                    dbFileId: uploadResult.key,
                    isUploading: false,
                    uploadedFileRate: 100
                  }
                : item
            )
          );
        } catch (error) {
          if (controller.signal.aborted) return;

          setSelectFiles((state) =>
            state.map((item) =>
              item.id === fileId
                ? {
                    ...item,
                    isUploading: false,
                    errorMsg: getErrText(error)
                  }
                : item
            )
          );
        } finally {
          uploadControllers.current.delete(fileId);
        }
      })
    );
  };

  const cancelUpload = useCallback((fileId: string) => {
    const controller = uploadControllers.current.get(fileId);
    if (controller) {
      controller.abort();
      uploadControllers.current.delete(fileId);
    }
    setSelectFiles((prev) => prev.filter((item) => item.id !== fileId));
  }, []);

  const { runAsync: onCreate, loading: creating } = useRequest(
    async () => {
      const succeededIds = new Set<string>();
      const failedErrors = new Map<string, string>();
      setSelectFiles((prev) =>
        prev.map((item) => (item.dbFileId ? { ...item, errorMsg: undefined } : item))
      );

      for (const item of readyFiles) {
        if (!item.dbFileId) continue;
        try {
          await postCreateDatasetMediaCollection({
            datasetId,
            parentId,
            fileId: item.dbFileId,
            type: collectionType
          });
          succeededIds.add(item.id);
        } catch (error) {
          failedErrors.set(item.id, getErrText(error));
        }
      }

      if (failedErrors.size > 0) {
        setSelectFiles((prev) =>
          prev
            .filter((item) => !succeededIds.has(item.id))
            .map((item) =>
              failedErrors.has(item.id)
                ? {
                    ...item,
                    errorMsg: failedErrors.get(item.id)
                  }
                : item
            )
        );
        const firstError = Array.from(failedErrors.values())[0];
        if (succeededIds.size === 0) {
          throw new Error(firstError);
        }
        toast({
          status: 'warning',
          title: firstError
        });
        return { allSucceeded: false };
      }

      return { allSucceeded: true };
    },
    {
      manual: true,
      onSuccess({ allSucceeded }) {
        if (!allSucceeded) return;
        toast({
          status: 'success',
          title: t('common:create_success')
        });
        router.replace({
          query: {
            datasetId: router.query.datasetId,
            ...(parentId ? { parentId } : {}),
            currentTab: TabEnum.collectionCard
          }
        });
      }
    }
  );

  if (!isMediaImportAvailable) {
    return (
      <Flex
        flexDirection={'column'}
        alignItems={'center'}
        justifyContent={'center'}
        maxW={'600px'}
        mx={'auto'}
        mt={16}
        p={8}
        borderRadius={'md'}
        border={'1px solid'}
        borderColor={'borderColor.low'}
        bg={'myGray.25'}
        gap={3}
      >
        <MyIcon
          name={isAudio ? 'file/fill/audio' : 'file/fill/video'}
          w={'32px'}
          color={'myGray.500'}
        />
        <Text fontSize={'sm'} color={'myGray.700'}>
          {isAudio
            ? t('dataset:please_config_audio_model_first')
            : t('dataset:please_config_video_model_first')}
        </Text>
      </Flex>
    );
  }

  return (
    <Box mt={5}>
      {isInlineBase64Mode && (
        <Flex
          mb={4}
          px={3.5}
          py={2.5}
          borderRadius={'md'}
          bg={'amber.50'}
          border={'1px solid'}
          borderColor={'amber.200'}
          alignItems={'center'}
          gap={2}
          fontSize={'xs'}
          color={'myGray.700'}
        >
          <MyIcon name={'common/info'} w={'16px'} color={'amber.600'} flexShrink={0} />
          <Text>
            {t('dataset:media_inline_base64_size_limit_tip', {
              limit: DATASET_MEDIA_INLINE_MAX_UPLOAD_FILE_SIZE_MB
            })}
          </Text>
        </Flex>
      )}
      <FileSelector
        fileType={fileType}
        selectFiles={selectFiles}
        onSelectFiles={onSelectFiles}
        maxCount={mediaUploadLimits.maxUploadFileCount}
        maxSizeMB={mediaUploadLimits.maxUploadFileSize}
      />

      <RenderUploadFiles
        files={selectFiles}
        setFiles={setSelectFiles}
        onCancelUpload={cancelUpload}
      />

      <Box textAlign={'right'} mt={5}>
        <Button
          isLoading={creating}
          isDisabled={readyFiles.length === 0 || hasUploading || creating}
          onClick={onCreate}
        >
          {readyFiles.length > 0
            ? isAudio
              ? t('dataset:confirm_import_audios', { num: readyFiles.length })
              : t('dataset:confirm_import_videos', { num: readyFiles.length })
            : t('common:comfirn_create')}
        </Button>
      </Box>
    </Box>
  );
};

export default React.memo(MediaDataset);
