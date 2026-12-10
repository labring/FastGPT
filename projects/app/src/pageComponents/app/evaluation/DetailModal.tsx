import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ModelStatusLabel } from '@/components/Select/ModelStatusLabel';
import { downloadFetch } from '@/web/common/system/utils';
import { useModelSummary } from '@/web/core/ai/model/useModelSummary';
import {
  deleteEvalItem,
  getEvalItemsList,
  retryEvalItem,
  updateEvalItem
} from '@/web/core/app/api/evaluation';
import {
  Accordion,
  AccordionButton,
  AccordionIcon,
  AccordionItem,
  AccordionPanel,
  Box,
  Button,
  Flex,
  IconButton,
  Input,
  ModalBody,
  Textarea
} from '@chakra-ui/react';
import type { updateEvalItemBody } from '@fastgpt/global/core/app/evaluation/api';
import {
  EvaluationStatusEnum,
  EvaluationStatusMap
} from '@fastgpt/global/core/app/evaluation/constants';
import type { evaluationType, listEvalItemsItem } from '@fastgpt/global/core/app/evaluation/type';
import Avatar from '@fastgpt/web/components/common/Avatar';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyModal from '@fastgpt/web/components/common/MyModal';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { type TFunction } from 'i18next';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useForm } from 'react-hook-form';

/** 判定评测项状态是否属于当前版本已知枚举；未知跨版本状态优先于错误分支处理，统一禁用轮询与写操作。 */
const isKnownEvaluationStatus = (status?: EvaluationStatusEnum): status is EvaluationStatusEnum =>
  status === EvaluationStatusEnum.queuing ||
  status === EvaluationStatusEnum.evaluating ||
  status === EvaluationStatusEnum.completed;

/** 判定评测项当前是否处于允许编辑的已知状态（排队中或已知状态报错）。 */
const canEditEvaluationItem = (item?: listEvalItemsItem): item is listEvalItemsItem =>
  Boolean(
    item &&
    isKnownEvaluationStatus(item.status) &&
    (item.status === EvaluationStatusEnum.queuing || !!item.errorMessage)
  );

const formatEvaluationStatus = (
  item: { status?: EvaluationStatusEnum; errorMessage?: string },
  t: TFunction
) => {
  if (!isKnownEvaluationStatus(item.status)) {
    return (
      <Box color="myGray.500" fontWeight={'medium'}>
        {t('common:UnKnow')}
      </Box>
    );
  }

  if (item.errorMessage) {
    return (
      <Box color="red.600" fontWeight={'medium'}>
        {t('dashboard_evaluation:error')}
      </Box>
    );
  }

  const statusConfig = {
    [EvaluationStatusEnum.queuing]: {
      color: 'myGray.500',
      key: t('dashboard_evaluation:queuing')
    },
    [EvaluationStatusEnum.evaluating]: {
      color: 'primary.600',
      key: t('dashboard_evaluation:evaluating')
    },
    [EvaluationStatusEnum.completed]: {
      color: 'green.600',
      key: t('dashboard_evaluation:completed')
    }
  };

  const config = statusConfig[item.status];

  return (
    <Box color={config.color} fontWeight={'medium'}>
      {config.key}
    </Box>
  );
};

const EvaluationDetailModal = ({
  evalDetail,
  onClose,
  fetchEvalList
}: {
  evalDetail: evaluationType;
  onClose: () => void;
  fetchEvalList: () => void;
}) => {
  const { t } = useSafeTranslation();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [pollingInterval, setPollingInterval] = useState(10000);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const modelDetail = useModelSummary({ modelId: evalDetail.evalModelId });

  const {
    data: evalItemsList,
    Pagination,
    pageSize,
    total,
    getData: fetchData
  } = usePagination(getEvalItemsList, {
    defaultPageSize: 20,
    pageSizeCacheKey: 'dashboard-evaluation-detail',
    params: {
      evalId: evalDetail._id
    },
    pollingInterval,
    scrollContainerRef
  });

  useEffect(() => {
    const hasRunningOrErrorTasks = evalItemsList.some((item) => {
      if (!isKnownEvaluationStatus(item.status)) return false;
      return (
        item.status === EvaluationStatusEnum.evaluating ||
        item.status === EvaluationStatusEnum.queuing ||
        !!item.errorMessage
      );
    });
    const frameId = window.requestAnimationFrame(() => {
      setPollingInterval(hasRunningOrErrorTasks ? 10000 : 0);
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [evalItemsList]);

  const evalItem = evalItemsList[selectedIndex];
  const isSelectedStatusKnown = isKnownEvaluationStatus(evalItem?.status);
  const isEditingCurrentItem = Boolean(
    editingItemId &&
    evalItem &&
    evalItem.evalItemId === editingItemId &&
    canEditEvaluationItem(evalItem)
  );

  // 翻页、切换选中项或轮询导致当前项 ID / 状态变化为不可编辑时，立即通过派生值关闭编辑界面，并在下一帧清理残留编辑目标。
  useEffect(() => {
    if (!editingItemId || isEditingCurrentItem) return;
    const frameId = window.requestAnimationFrame(() => {
      setEditingItemId(null);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [editingItemId, isEditingCurrentItem]);

  const statusMap = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(EvaluationStatusMap).map(([key, config]) => [key, { label: t(config.name) }])
      ),
    [t]
  );

  const { runAsync: exportEval, loading: isDownloading } = useRequest(async () => {
    await downloadFetch({
      url: `/api/proApi/core/app/evaluation/exportItems?evalId=${evalDetail._id}`,
      filename: `${evalDetail.name}.xlsx`,
      body: {
        title: t('dashboard_evaluation:evaluation_export_title'),
        statusMap
      }
    });
  });

  const { runAsync: delEvalItem, loading: isLoadingDelete } = useRequest(deleteEvalItem, {
    onSuccess: () => {
      fetchData();
      fetchEvalList();
    }
  });

  const { runAsync: rerunItem, loading: isLoadingRerun } = useRequest(retryEvalItem, {
    onSuccess: () => {
      fetchData();
      fetchEvalList();
    }
  });

  const { runAsync: updateItem, loading: isLoadingUpdate } = useRequest(
    async ({ targetItemId, data }: { targetItemId: string; data: updateEvalItemBody }) => {
      await updateEvalItem({ ...data, evalItemId: targetItemId });
    },
    {
      onSuccess: () => {
        fetchData();
        fetchEvalList();
      }
    }
  );

  const { register, handleSubmit, reset } = useForm<updateEvalItemBody>();

  const buildEditFormValues = (item: listEvalItemsItem): Partial<updateEvalItemBody> => ({
    question: item.question,
    expectedResponse: item.expectedResponse,
    ...(item.globalVariables ? { variables: { ...item.globalVariables } } : {})
  });

  return (
    <>
      <MyModal
        isOpen
        onClose={onClose}
        iconSrc={'common/detail'}
        iconColor={'primary.600'}
        title={t('dashboard_evaluation:task_detail')}
        w={['90vw', '1200px']}
        maxW={['90vw', '1200px']}
        maxH={'95vh'}
        h={'100%'}
        isCentered
      >
        <ModalBody py={6} px={9} display={'flex'} flexDirection={'column'}>
          {/* Summary */}
          <Flex
            border={'1px solid'}
            borderColor={'primary.200'}
            bg={'primary.50'}
            borderRadius={'12px'}
            px={10}
            py={5}
            justifyContent={'space-between'}
            fontSize={'14px'}
          >
            <Box>
              <Box mb={3} color={'myGray.600'}>
                {t('dashboard_evaluation:task_name')}
              </Box>
              <Box color={'myGray.900'} fontWeight={'medium'}>
                {evalDetail?.name}
              </Box>
            </Box>
            <Box>
              <Box mb={3} color={'myGray.600'}>
                {t('dashboard_evaluation:Evaluation_model')}
              </Box>
              <Flex gap={1.5}>
                <ModelStatusLabel
                  modelId={evalDetail.evalModelId}
                  {...modelDetail}
                  avatarSize="1.25rem"
                />
              </Flex>
            </Box>
            <Box>
              <Box mb={3} color={'myGray.600'}>
                {t('dashboard_evaluation:Evaluation_app')}
              </Box>
              <Flex gap={1.5}>
                <Avatar src={evalDetail?.appAvatar} w={5} borderRadius={'4px'} />
                <Box color={'myGray.900'} fontWeight={'medium'}>
                  {evalDetail?.appName}
                </Box>
              </Flex>
            </Box>
            <Box>
              <Box mb={3} color={'myGray.600'}>
                {t('dashboard_evaluation:Progress')}
              </Box>
              <Flex color={'myGray.900'} fontWeight={'medium'} alignItems={'center'}>
                {evalDetail?.completedCount}
                <Box color={'myGray.600'} mr={2}>{`/${evalDetail?.totalCount}`}</Box>
                {evalDetail?.errorMessage && (
                  <MyTooltip label={t('common:code_error.team_error.ai_points_not_enough')}>
                    <Flex alignItems={'center'}>
                      <Box fontWeight={'medium'} color={'adora.600'} fontSize={'12px'}>
                        {t('dashboard_evaluation:paused')}
                      </Box>
                      <MyIcon name={'common/help'} w={4} color={'adora.600'} ml={0.5} />
                    </Flex>
                  </MyTooltip>
                )}
              </Flex>
            </Box>
            <Box>
              <Box mb={3} color={'myGray.600'}>
                {t('dashboard_evaluation:Overall_score')}
              </Box>
              <Box color={'myGray.900'} fontWeight={'medium'}>
                {typeof evalDetail.score === 'number' ? (evalDetail.score * 100).toFixed(2) : '-'}
              </Box>
            </Box>
          </Flex>

          <Box
            mt={4}
            borderRadius={'16px'}
            border={'1px solid'}
            borderColor={'myGray.200'}
            flex={'1 0 0'}
            h={0}
          >
            <Flex h={16} w={'full'} borderBottom={'1px solid'} borderColor={'myGray.200'}>
              <Flex
                alignItems={'center'}
                justifyContent={'space-between'}
                px={6}
                h={'full'}
                w={2 / 3}
                borderRight={'1px solid'}
                borderColor={'myGray.200'}
              >
                <Flex gap={2}>
                  <MyIcon name={'common/list'} w={5} color={'primary.600'} />
                  <Box
                    fontSize={14}
                    color={'myGray.900'}
                    fontWeight={'medium'}
                  >{`${t('dashboard_evaluation:data_list')}: ${evalDetail?.totalCount}`}</Box>
                </Flex>

                <Button
                  variant={'whitePrimary'}
                  leftIcon={<MyIcon name={'export'} w={4} />}
                  onClick={async () => {
                    await exportEval();
                  }}
                  isLoading={isDownloading}
                >
                  {t('dashboard_evaluation:export')}
                </Button>
              </Flex>
              <Flex
                alignItems={'center'}
                justifyContent={'space-between'}
                px={6}
                h={'full'}
                w={1 / 3}
              >
                <Flex gap={2}>
                  <MyIcon name={'common/detail'} w={5} color={'primary.600'} />
                  <Box fontSize={14} color={'myGray.900'} fontWeight={'medium'}>
                    {t('dashboard_evaluation:detail')}
                  </Box>
                </Flex>
                {evalItem && (
                  <Flex gap={2}>
                    {isEditingCurrentItem ? (
                      <Button
                        fontSize={'sm'}
                        isLoading={isLoadingUpdate}
                        onClick={handleSubmit(async (data) => {
                          if (
                            !editingItemId ||
                            !evalItem ||
                            evalItem.evalItemId !== editingItemId ||
                            !canEditEvaluationItem(evalItem)
                          ) {
                            setEditingItemId(null);
                            return;
                          }
                          await updateItem({ targetItemId: editingItemId, data });
                          setEditingItemId(null);
                        })}
                      >
                        {t('common:Save')}
                      </Button>
                    ) : (
                      <>
                        {canEditEvaluationItem(evalItem) && (
                          <IconButton
                            aria-label="edit"
                            size={'mdSquare'}
                            variant={'whitePrimary'}
                            icon={<MyIcon name={'edit'} w={4} />}
                            onClick={() => {
                              // 重置整份表单值（含变量映射），防止跨记录复用 useForm 时把上一条的旧字段提交给当前项。
                              reset(buildEditFormValues(evalItem));
                              setEditingItemId(evalItem.evalItemId);
                            }}
                          />
                        )}
                        {isSelectedStatusKnown && !!evalItem.errorMessage && (
                          <IconButton
                            aria-label="restroe"
                            size={'mdSquare'}
                            variant={'whitePrimary'}
                            icon={<MyIcon name={'common/confirm/restoreTip'} w={4} />}
                            isLoading={isLoadingRerun}
                            onClick={() => {
                              rerunItem({
                                evalItemId: evalItem.evalItemId
                              });
                            }}
                          />
                        )}
                        {isSelectedStatusKnown &&
                          (evalItem.status === EvaluationStatusEnum.queuing ||
                            !!evalItem.errorMessage) && (
                            <PopoverConfirm
                              Trigger={
                                <IconButton
                                  aria-label="delete"
                                  size={'mdSquare'}
                                  variant={'whiteDanger'}
                                  icon={<MyIcon name={'delete'} w={4} />}
                                  isLoading={isLoadingDelete}
                                />
                              }
                              type="delete"
                              content={t('dashboard_evaluation:comfirm_delete_item')}
                              onConfirm={() =>
                                delEvalItem({
                                  evalId: evalDetail._id,
                                  itemId: evalItem.evalItemId
                                })
                              }
                            />
                          )}
                      </>
                    )}
                  </Flex>
                )}
              </Flex>
            </Flex>
            <Flex flex={1} h={'calc(100% - 64px)'} overflow={'hidden'}>
              <Flex
                h={'full'}
                w={2 / 3}
                borderRight={'1px solid'}
                borderColor={'myGray.200'}
                flexDirection={'column'}
              >
                <Box w="full" flex={1} overflow={'hidden'} display="flex" flexDirection="column">
                  <Flex
                    h={10}
                    alignItems={'center'}
                    borderBottom="1px solid"
                    borderColor="myGray.200"
                    fontSize={14}
                    color={'myGray.600'}
                    mx={6}
                    mt={5}
                  >
                    <Box flex={3} px={4} borderRight={'1px solid'} borderColor={'myGray.200'}>
                      {t('dashboard_evaluation:question')}
                    </Box>
                    <Box flex={2} px={4} borderRight={'1px solid'} borderColor={'myGray.200'}>
                      {t('dashboard_evaluation:stauts')}
                    </Box>
                    <Box flex={2} px={4}>
                      {t('dashboard_evaluation:Overall_score')}
                    </Box>
                  </Flex>

                  <Box ref={scrollContainerRef} flex={1} overflow={'auto'} px={6}>
                    {evalItemsList.map((item: listEvalItemsItem, index: number) => {
                      const formattedStatus = formatEvaluationStatus(item, t);

                      return (
                        <Flex
                          key={index}
                          py={3}
                          fontSize={'14px'}
                          border={'1px solid'}
                          borderColor={index === selectedIndex ? 'primary.600' : 'transparent'}
                          borderBottomColor={index !== selectedIndex ? 'myGray.100' : ''}
                          _hover={{ bg: 'primary.50' }}
                          borderRadius={'sm'}
                          cursor={'pointer'}
                          onClick={() => {
                            setSelectedIndex(index);
                            setEditingItemId(null);
                          }}
                        >
                          <Box flex={3} px={4}>
                            <Flex gap={2}>
                              <Box color="myGray.500">
                                {index < 9 ? `0${index + 1}` : index + 1}
                              </Box>
                              <Box noOfLines={3} textOverflow="ellipsis" overflow="hidden">
                                {item.question}
                              </Box>
                            </Flex>
                          </Box>
                          <Box flex={2} px={4}>
                            {formattedStatus}
                          </Box>
                          <Box flex={2} px={4} color={'myGray.600'}>
                            {typeof item.score === 'number' ? (item.score * 100).toFixed(2) : '-'}
                          </Box>
                        </Flex>
                      );
                    })}
                  </Box>

                  {total >= pageSize && (
                    <Flex my={3} justifyContent={'center'}>
                      <Pagination />
                    </Flex>
                  )}
                </Box>
              </Flex>
              {evalItem ? (
                <Flex
                  fontSize={'14px'}
                  w={1 / 3}
                  px={6}
                  py={6}
                  flexDirection={'column'}
                  overflow={'auto'}
                >
                  {!isEditingCurrentItem && evalItem?.errorMessage && (
                    <Box
                      p={4}
                      bg={'red.50'}
                      border={'1px solid'}
                      borderColor={'red.200'}
                      borderRadius={'12px'}
                      color={'red.600'}
                      mb={5}
                    >
                      {evalItem?.errorMessage}
                    </Box>
                  )}
                  {Object.keys(evalItem?.globalVariables || {}).length > 0 && (
                    <Box borderBottom={'1px solid'} borderColor={'myGray.200'} mb={5}>
                      <Accordion allowToggle defaultIndex={[0]}>
                        <AccordionItem border={'none'}>
                          <AccordionButton
                            px={0}
                            py={2}
                            _hover={{ bg: 'transparent' }}
                            justifyContent={'flex-start'}
                          >
                            <Box flex="1" textAlign="left" fontSize={14}>
                              {t('dashboard_evaluation:variables')}
                            </Box>
                            <AccordionIcon />
                          </AccordionButton>
                          <AccordionPanel px={0} py={3}>
                            {Object.entries(evalItem?.globalVariables || {}).map(
                              ([key, value], index, arr) => (
                                <Flex
                                  key={key}
                                  border={'1px solid'}
                                  borderColor={'myGray.200'}
                                  borderTopLeftRadius={index === 0 ? 'sm' : 0}
                                  borderTopRightRadius={index === 0 ? 'sm' : 0}
                                  borderBottomLeftRadius={index === arr.length - 1 ? 'sm' : 0}
                                  borderBottomRightRadius={index === arr.length - 1 ? 'sm' : 0}
                                >
                                  <Box
                                    w={1 / 3}
                                    borderRight={'1px solid'}
                                    borderColor={'myGray.200'}
                                    py={2}
                                    px={3}
                                  >
                                    {key}
                                  </Box>
                                  <Box w={2 / 3}>
                                    {isEditingCurrentItem ? (
                                      <Input
                                        key={`${evalItem.evalItemId}-var-${key}`}
                                        {...register(`variables.${key}`)}
                                        bg={'myGray.25'}
                                        defaultValue={value}
                                        border={'none'}
                                      />
                                    ) : (
                                      <Box color={'myGray.900'} px={3} py={2}>
                                        {value}
                                      </Box>
                                    )}
                                  </Box>
                                </Flex>
                              )
                            )}
                          </AccordionPanel>
                        </AccordionItem>
                      </Accordion>
                    </Box>
                  )}
                  <Box borderBottom={'1px solid'} borderColor={'myGray.200'} pb={5}>
                    <Box>{t('dashboard_evaluation:question')}</Box>
                    {isEditingCurrentItem ? (
                      <Textarea
                        key={`${evalItem.evalItemId}-question`}
                        {...register('question')}
                        bg={'myGray.25'}
                        defaultValue={evalItem?.question}
                      />
                    ) : (
                      <Box color={'myGray.900'} mt={3}>
                        {evalItem?.question}
                      </Box>
                    )}
                  </Box>

                  <Box borderBottom={'1px solid'} borderColor={'myGray.200'} py={5}>
                    <Box>{t('dashboard_evaluation:standard_response')}</Box>
                    {isEditingCurrentItem ? (
                      <Textarea
                        key={`${evalItem.evalItemId}-expectedResponse`}
                        {...register('expectedResponse')}
                        bg={'myGray.25'}
                        defaultValue={evalItem?.expectedResponse}
                      />
                    ) : (
                      <Box color={'myGray.900'} mt={3}>
                        {evalItem?.expectedResponse}
                      </Box>
                    )}
                  </Box>

                  {!isEditingCurrentItem && (
                    <Box borderBottom={'1px solid'} borderColor={'myGray.200'} py={5}>
                      <Box>{t('dashboard_evaluation:app_response')}</Box>
                      <Box color={'myGray.900'} mt={3}>
                        {evalItem?.response}
                      </Box>
                    </Box>
                  )}
                </Flex>
              ) : (
                <EmptyTip w={1 / 3} h={'full'} />
              )}
            </Flex>
          </Box>
        </ModalBody>
      </MyModal>
    </>
  );
};

export default EvaluationDetailModal;
