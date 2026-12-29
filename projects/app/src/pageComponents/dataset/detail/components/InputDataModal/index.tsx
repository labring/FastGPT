import React from 'react';
import { Box, Flex } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import DataInputPanel from './DataInputPanel';
import IndexInputPanel from './IndexInputPanel';
import { TabEnum, useInputDataModal, type InputDataType } from './useInputDataModal';

const InputDataModal = ({
  collectionId,
  dataId,
  defaultValue,
  onClose,
  onSuccess
}: {
  collectionId: string;
  dataId?: string;
  defaultValue?: { q?: string; a?: string; imagePreivewUrl?: string };
  onClose: () => void;
  onSuccess: (data: InputDataType & { dataId: string }) => void;
}) => {
  const { t } = useTranslation();
  const {
    collection,
    currentTab,
    mediaMeta,
    deletingIndexClientId,
    savingIndexClientIds,
    editingIndexClientId,
    focusIndexClientId,
    imagePreivewUrl,
    indexes,
    initLoading,
    isDeletingIndex,
    isSavingIndex,
    isImporting,
    isUpdating,
    maxToken,
    pageEnd,
    pageStart,
    register,
    showTabs,
    submitData,
    watchedIndexes,
    onDeleteIndex,
    onSaveIndex,
    onAddIndex,
    setCurrentTab,
    clearFocusIndexClientId,
    markEditingIndex,
    clearEditingIndex,
    markDeletingIndex,
    updateIndexFold
  } = useInputDataModal({
    collectionId,
    dataId,
    defaultValue,
    onSuccess
  });
  const fileName = collection.sourceName || t('common:unknow_source');

  return (
    <MyModal
      isOpen={true}
      isCentered
      w={['calc(100vw - 32px)', '800px']}
      onClose={onClose}
      closeOnOverlayClick={false}
      maxW={['calc(100vw - 32px)', '800px']}
      h={['auto', currentTab === TabEnum.image ? '584px' : '620px']}
      maxH={['90vh', 'calc(100vh - 48px)']}
      borderRadius={'10px'}
      bg={'white'}
      boxShadow={'3.5'}
      headerStyles={{ pr: 16 }}
      title={
        <Flex alignItems={'center'} gap={'8px'} w={'100%'} overflow={'hidden'}>
          <MyTooltip label={fileName} showOnlyWhenOverflow>
            <Box
              flex={'1'}
              minW={0}
              className={'textEllipsis'}
              fontSize={['xl', '20px']}
              lineHeight={['28px', '26px']}
              fontWeight={'500'}
              letterSpacing={'0.15px'}
              color={'black'}
              whiteSpace={'nowrap'}
              overflow={'hidden'}
              textOverflow={'ellipsis'}
            >
              {fileName}
            </Box>
          </MyTooltip>
          {/* 原始文件页码（IPD 1154869）：与卡片底栏同款样式，无值不渲染 */}
          {pageStart !== null &&
            pageStart !== undefined &&
            pageEnd !== null &&
            pageEnd !== undefined && (
              <Box
                flexShrink={0}
                px={2}
                py={1}
                borderRadius={'sm'}
                border={'1px'}
                borderColor={'myGray.200'}
                color={'myGray.600'}
                fontSize={'mini'}
                h={'24px'}
                display={'flex'}
                alignItems={'center'}
              >
                {pageStart === pageEnd
                  ? t('dataset:chunk_page', { pageStart, pageEnd })
                  : t('dataset:chunk_page_range', { pageStart, pageEnd })}
              </Box>
            )}
        </Flex>
      }
      isLoading={initLoading}
      overflow={'hidden'}
    >
      <Box
        display={'flex'}
        flexDir={'column'}
        flex={'1 0 0'}
        minH={['300px', currentTab === TabEnum.image ? '450px' : '506px']}
        h={'100%'}
        overflow={'hidden'}
      >
        {!initLoading && (
          <Flex
            flexDir={'column'}
            gap={'24px'}
            w={'100%'}
            flex={'1 0 0'}
            h={['auto', '100%']}
            minH={0}
          >
            {showTabs && (
              <Flex
                h={'32px'}
                gap={'16px'}
                borderBottom={'1px solid'}
                borderColor={'borderColor.low'}
                flexShrink={0}
              >
                {[
                  { label: t('common:dataset_data_input_chunk'), value: TabEnum.chunk },
                  { label: t('common:dataset_data_input_qa'), value: TabEnum.qa }
                ].map((item) => {
                  const isActive = currentTab === item.value;
                  return (
                    <Flex
                      key={item.value}
                      alignItems={'center'}
                      justifyContent={'center'}
                      h={'32px'}
                      px={'4px'}
                      borderBottom={'1.5px solid'}
                      borderColor={isActive ? 'primary.600' : 'transparent'}
                      color={isActive ? 'primary.700' : 'myGray.500'}
                      fontSize={'16px'}
                      lineHeight={'24px'}
                      fontWeight={'500'}
                      letterSpacing={'0.15px'}
                      cursor={'pointer'}
                      onClick={() => setCurrentTab(item.value)}
                    >
                      {item.label}
                    </Flex>
                  );
                })}
              </Flex>
            )}

            <Flex flex={'1 0 0'} h={['auto', 0]} gap={'32px'} flexDir={['column', 'row']} minH={0}>
              <DataInputPanel
                canWrite={collection.permission.hasWritePer}
                collectionId={collection._id || collectionId}
                collectionType={collection.type}
                sourceName={collection.sourceName}
                mediaMeta={mediaMeta}
                currentTab={currentTab}
                imagePreivewUrl={imagePreivewUrl}
                isImporting={isImporting}
                isUpdating={isUpdating}
                isIndexEditing={!!editingIndexClientId || isSavingIndex}
                register={register}
                submitData={submitData}
              />
              <IndexInputPanel
                canWrite={collection.permission.hasWritePer}
                headerH={showTabs ? '20px' : '32px'}
                deletingIndexClientId={deletingIndexClientId}
                savingIndexClientIds={savingIndexClientIds}
                focusIndexClientId={focusIndexClientId}
                indexes={indexes}
                isDeletingIndex={isDeletingIndex}
                maxToken={maxToken}
                register={register}
                watchedIndexes={watchedIndexes}
                onAddIndex={onAddIndex}
                onDeleteIndex={onDeleteIndex}
                onSaveIndex={onSaveIndex}
                onAutoFocusIndex={clearFocusIndexClientId}
                onIndexFocus={markEditingIndex}
                onIndexBlur={clearEditingIndex}
                onDeleteIntent={markDeletingIndex}
                updateIndexFold={updateIndexFold}
              />
            </Flex>
          </Flex>
        )}
      </Box>
    </MyModal>
  );
};

export default React.memo(InputDataModal);
