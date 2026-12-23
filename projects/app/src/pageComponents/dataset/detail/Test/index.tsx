import { useSystemStore } from '@/web/common/system/useSystemStore';
import { DatasetPageContext } from '@/web/core/dataset/context/datasetPageContext';
import { Box, useDisclosure } from '@chakra-ui/react';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useTranslation } from 'next-i18next';
import dynamic from 'next/dynamic';
import React, { useCallback, useEffect, useRef } from 'react';
import { useContextSelector } from 'use-context-selector';
import TestHistories from './components/TestHistories';
import TestInputPanel from './components/TestInputPanel';
import TestResults from './components/TestResults';
import { SEARCH_TEST_IMAGE_UPLOAD_ENABLED } from './constants';
import { useDatasetSearchTest } from './hooks/useDatasetSearchTest';
import { useSearchTestImages } from './hooks/useSearchTestImages';

const DatasetParamsModal = dynamic(() => import('@/components/core/app/DatasetParamsModal'));

const Test = ({ datasetId }: { datasetId: string }) => {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const { feConfigs } = useSystemStore();
  const datasetDetail = useContextSelector(DatasetPageContext, (v) => v.datasetDetail);
  const isExternalDataset = datasetDetail.type === DatasetTypeEnum.externalDataset;
  const externalPluginUnavailable =
    isExternalDataset && datasetDetail.externalDatasetMeta?.available === false;
  const externalPluginDisplayName = isExternalDataset
    ? (datasetDetail.externalDatasetMeta?.pluginName
        ? parseI18nString(
            datasetDetail.externalDatasetMeta.pluginName as any,
            i18n.language || 'zh-CN'
          )
        : undefined) || datasetDetail.externalDatasetConfig?.pluginId
    : undefined;

  const toastedUnavailableIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      datasetDetail._id === datasetId &&
      externalPluginUnavailable &&
      toastedUnavailableIdRef.current !== datasetId
    ) {
      toastedUnavailableIdRef.current = datasetId;
      toast({
        status: 'error',
        title: t('dataset:external_dataset_plugin_unavailable')
      });
    }
  }, [datasetDetail._id, datasetId, externalPluginUnavailable, t, toast]);
  const externalInputProps =
    (datasetDetail.externalDatasetMeta?.inputSchema as { properties?: Record<string, unknown> })
      ?.properties ?? {};
  // Image search is only meaningful when the dataset has a vision vector model or VLM configured (or external plugin declares imageUrls).
  const canUseImageSearch = isExternalDataset
    ? Boolean(externalInputProps.imageUrls)
    : !!datasetDetail.vectorModel?.config.vision || !!datasetDetail.vlmModel;

  const {
    ImageFileSelector,
    queryImageRefs,
    uploadingImageCount,
    showSearchTestImageEntry,
    onOpenImageSelector,
    onSelectFile,
    removeImage
  } = useSearchTestImages({
    datasetId,
    canUseImageSearch,
    uploadFileMaxSize: feConfigs?.limit?.uploadFileMaxSize
  });

  const {
    currentDatasetTestItem,
    inputText,
    searchParams,
    setValue,
    register,
    onSubmit,
    textTestIsLoading,
    setDatasetTestItem
  } = useDatasetSearchTest({
    datasetId,
    queryImageRefs: showSearchTestImageEntry ? queryImageRefs : []
  });

  const {
    isOpen: isOpenSelectMode,
    onOpen: onOpenSelectMode,
    onClose: onCloseSelectMode
  } = useDisclosure();

  // Text and image can both be search inputs for native multimodal datasets; external dataset plugins require non-empty text query.
  const canSubmit = isExternalDataset
    ? !!inputText?.trim()
    : !!inputText?.trim() || (showSearchTestImageEntry && queryImageRefs.length > 0);

  const handleSubmitTest = useCallback(() => {
    if (externalPluginUnavailable) {
      toast({
        status: 'error',
        title: t('dataset:external_dataset_plugin_unavailable')
      });
      return;
    }
    onSubmit();
  }, [externalPluginUnavailable, onSubmit, t, toast]);

  return (
    <Box h={'100%'} display={['block', 'flex']}>
      <Box
        h={['auto', '100%']}
        display={['block', 'flex']}
        flexDirection={'column'}
        flex={['unset', '0 0 468px']}
        w={['100%', '468px']}
        p={4}
        gap={6}
        borderRightWidth={['0', '1px']}
        borderRightStyle={'solid'}
        borderRightColor={'borderColor.low'}
      >
        <TestInputPanel
          canSubmit={canSubmit}
          canUseImageSearch={canUseImageSearch}
          datasetMaxToken={datasetDetail.vectorModel?.config.maxToken}
          isLoading={textTestIsLoading}
          onOpenImageSelector={onOpenImageSelector}
          onOpenSelectMode={onOpenSelectMode}
          onRemoveImage={removeImage}
          onSubmit={handleSubmitTest}
          queryImageRefs={queryImageRefs}
          register={register}
          showSearchConfig={!isExternalDataset}
          showSearchTestImageEntry={showSearchTestImageEntry}
          uploadingImageCount={uploadingImageCount}
        />

        <Box overflow={'overlay'} display={['none', 'block']}>
          <TestHistories
            datasetId={datasetId}
            datasetTestItem={currentDatasetTestItem}
            onSelect={setDatasetTestItem}
            onClearSelect={() => setDatasetTestItem(undefined)}
          />
        </Box>
      </Box>

      <Box p={4} h={['auto', '100%']} overflow={'overlay'} flex={'1 0 0'} bg={'white'}>
        <TestResults
          datasetTestItem={currentDatasetTestItem}
          isExternalDataset={isExternalDataset}
          externalDatasetLabel={externalPluginDisplayName}
        />
      </Box>

      {isOpenSelectMode && !isExternalDataset && (
        <DatasetParamsModal
          {...searchParams}
          maxTokens={20000}
          onClose={onCloseSelectMode}
          onSuccess={(e) => {
            setValue('searchParams', {
              ...searchParams,
              ...e
            });
          }}
        />
      )}
      {SEARCH_TEST_IMAGE_UPLOAD_ENABLED && <ImageFileSelector onSelect={onSelectFile} />}
    </Box>
  );
};

export default React.memo(Test);
