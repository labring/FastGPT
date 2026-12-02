import React, { useEffect, useRef } from 'react';
import { useTheme, Button, Box, Card, Flex, Grid } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import DatasetSelectModal, { useDatasetSelect } from '@/components/core/dataset/SelectModal';
import dynamic from 'next/dynamic';
import { type AdminFbkType } from '@fastgpt/global/core/chat/type';
import SelectCollections from '@/web/core/dataset/components/SelectCollections';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useVirtualGridList } from '@fastgpt/web/hooks/useVirtualGridList';
import { getDatasetDataItemById } from '@/web/core/dataset/api/data';

const InputDataModal = dynamic(
  () => import('@/pageComponents/dataset/detail/components/InputDataModal')
);

export type AdminMarkType = {
  feedbackDataId?: string;
  datasetId?: string;
  collectionId?: string;
  q: string;
  a?: string;
};

const SelectMarkCollection = ({
  adminMarkData,
  setAdminMarkData,
  onSuccess,
  onClose
}: {
  adminMarkData: AdminMarkType;
  setAdminMarkData: (e: AdminMarkType) => void;
  onClose: () => void;
  onSuccess: (adminFeedback: AdminFbkType) => void;
}) => {
  const { t } = useTranslation();
  const theme = useTheme();
  const { paths, setParentId, datasets, isFetching, ScrollData, parentId } = useDatasetSelect();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const { gridRef, renderVirtualGridItems } = useVirtualGridList({
    list: datasets,
    listKey: `mark-dataset-select-${parentId}`,
    scrollContainerRef,
    defaultColumnCount: 3,
    estimatedRowHeight: 80,
    estimatedRowGap: 12
  });

  const needsLegacyCollectionResolve = Boolean(
    adminMarkData.feedbackDataId && !adminMarkData.collectionId
  );

  // 历史标注记录只存了 feedbackDataId 而缺少 collectionId：编辑时先按条目 ID 查出真实归属集合，
  // 避免让用户误选另一个集合导致数据更新在旧集合 A、标注却记成新集合 B。
  useEffect(() => {
    const legacyFeedbackDataId = adminMarkData.feedbackDataId;
    if (!legacyFeedbackDataId || adminMarkData.collectionId) return;

    let cancelled = false;

    void getDatasetDataItemById(legacyFeedbackDataId)
      .then((detail) => {
        if (cancelled) return;
        if (detail?.collectionId) {
          setAdminMarkData({
            ...adminMarkData,
            datasetId: detail.datasetId || adminMarkData.datasetId,
            collectionId: detail.collectionId
          });
        } else {
          // 找不到原集合信息时清除旧条目引用，退回新建标注流程避免错配集合。
          setAdminMarkData({
            ...adminMarkData,
            feedbackDataId: undefined
          });
        }
      })
      .catch(() => {
        if (cancelled) return;
        setAdminMarkData({
          ...adminMarkData,
          feedbackDataId: undefined
        });
      });

    return () => {
      cancelled = true;
    };
  }, [adminMarkData, setAdminMarkData]);

  if (needsLegacyCollectionResolve) {
    return null;
  }

  return (
    <>
      {/* select dataset */}
      {!adminMarkData.datasetId && (
        <DatasetSelectModal
          isOpen
          paths={paths}
          onClose={onClose}
          setParentId={setParentId}
          isLoading={isFetching && datasets.length === 0}
          tips={t('common:core.chat.Select dataset Desc')}
        >
          {datasets.length === 0 && <EmptyTip text={t('chat:empty_directory')}></EmptyTip>}
          <ScrollData ScrollContainerRef={scrollContainerRef} flex={1} minH={0}>
            <Grid
              ref={gridRef}
              display={'grid'}
              gridTemplateColumns={['repeat(1,1fr)', 'repeat(2,1fr)', 'repeat(3,1fr)']}
              gridGap={3}
              userSelect={'none'}
            >
              {renderVirtualGridItems((item) => (
                <Card
                  key={item._id}
                  data-virtual-item=""
                  p={3}
                  border={theme.borders.base}
                  boxShadow={'sm'}
                  h={'80px'}
                  cursor={'pointer'}
                  _hover={{
                    boxShadow: 'md'
                  }}
                  onClick={() => {
                    if (item.type === DatasetTypeEnum.folder) {
                      setParentId(item._id);
                    } else {
                      setAdminMarkData({ ...adminMarkData, datasetId: item._id });
                    }
                  }}
                >
                  <Flex alignItems={'center'} h={'38px'}>
                    <Avatar src={item.avatar} w={'2rem'} borderRadius={'sm'}></Avatar>
                    <MyTooltip label={item.name} showOnlyWhenOverflow>
                      <Box ml={3} className="textEllipsis">
                        {item.name}
                      </Box>
                    </MyTooltip>
                  </Flex>
                  <Flex justifyContent={'flex-end'} alignItems={'center'} fontSize={'sm'}>
                    <MyIcon mr={1} name="kbTest" w={'12px'} />
                    <Box color={'myGray.500'}>
                      {item.vectorModel?.name ?? t('dataset:index_model_unavailable')}
                    </Box>
                  </Flex>
                </Card>
              ))}
            </Grid>
          </ScrollData>
        </DatasetSelectModal>
      )}

      {/* select collection */}
      {adminMarkData.datasetId && !adminMarkData.feedbackDataId && (
        <SelectCollections
          datasetId={adminMarkData.datasetId}
          type={'collection'}
          title={t('common:dataset.collections.Select One Collection To Store')}
          onClose={onClose}
          onChange={({ collectionIds }) => {
            setAdminMarkData({
              ...adminMarkData,
              collectionId: collectionIds[0]
            });
          }}
          CustomFooter={
            <Button
              variant={'whiteBase'}
              mr={2}
              onClick={() => {
                setAdminMarkData({
                  ...adminMarkData,
                  datasetId: undefined
                });
              }}
            >
              {t('common:last_step')}
            </Button>
          }
        />
      )}

      {/* input data */}
      {adminMarkData.datasetId && adminMarkData.collectionId && (
        <InputDataModal
          onClose={() => {
            // 编辑已有标注时条目归属集合固定，关闭编辑器直接退出，避免退回集合选择导致死循环或错配集合。
            if (adminMarkData.feedbackDataId) {
              onClose();
              return;
            }
            setAdminMarkData({
              ...adminMarkData,
              collectionId: undefined
            });
          }}
          collectionId={adminMarkData.collectionId}
          dataId={adminMarkData.feedbackDataId}
          defaultValue={{
            q: adminMarkData.q,
            a: adminMarkData.a
          }}
          onSuccess={(data) => {
            if (
              !data.q ||
              !adminMarkData.datasetId ||
              !adminMarkData.collectionId ||
              !data.dataId
            ) {
              return onClose();
            }

            onSuccess({
              feedbackDataId: data.dataId,
              datasetId: adminMarkData.datasetId,
              collectionId: adminMarkData.collectionId,
              q: data.q,
              a: data.a
            });
            onClose();
          }}
        />
      )}
    </>
  );
};

export default React.memo(SelectMarkCollection);
