import React, { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Box, Button, Flex, Grid, Text } from '@chakra-ui/react';
import { useInfiniteQuery, useMutation, useQueries } from '@tanstack/react-query';
import { useMemoizedFn } from 'ahooks';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  ModelIssueCategory,
  ModelIssueResourceItem,
  ReplacePersonalModelReferencesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import AIModelSelector from '@/components/Select/AIModelSelector';
import { getModelIssues, postReplacePersonalModelReferences } from '@/web/core/ai/model/api';
import { getDatasetsV2 } from '@/web/core/dataset/api';
import RelatedDatasetAppsModal from './RelatedDatasetAppsModal';
import {
  buildPersonalReplacement,
  getPersonalReplacementModelType,
  maxPersonalReplacementItems,
  modelIssueKey,
  selectPersonalReplacement,
  type PersonalReplacementSelection
} from './personalReplacement';
import { getReplacementSourceDisplay } from './replacementSourceDisplay';

const pageSize = 30;
const columns = 'minmax(0, 44%) minmax(0, 1fr)';
const viewResourceText = {
  agent: i18nT('config_model:personal_view_app'),
  tool: i18nT('config_model:personal_view_tool'),
  dataset: i18nT('config_model:personal_view_dataset')
};
const slotText = {
  agent: i18nT('config_model:personal_agent_slot'),
  vlm: i18nT('config_model:personal_vlm_slot'),
  audio: i18nT('config_model:personal_audio_slot'),
  video: i18nT('config_model:personal_video_slot'),
  embedding: i18nT('config_model:personal_embedding_slot')
};
const statusText = {
  invalid: i18nT('config_model:replace_inactive'),
  disabled: i18nT('config_model:replace_inactive'),
  upcoming_deprecation: i18nT('config_model:replace_upcoming_tab')
};
const statusOrder = { invalid: 0, disabled: 1, upcoming_deprecation: 2, [UNKNOWN_ENUM_VALUE]: 3 };

/** 按资源和槽位保留个人选择，提交后刷新异常列表及当前页面。 */
const PersonalModelReplaceModal = ({
  category,
  teamId,
  onClose,
  onReplaced
}: {
  category: ModelIssueCategory;
  teamId: string;
  onClose: () => void;
  onReplaced: () => void;
}) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const [selection, setSelection] = useState<PersonalReplacementSelection>(() => new Map());
  const [failures, setFailures] = useState<ReplacePersonalModelReferencesResponse['failedItems']>();
  const [relatedDatasetId, setRelatedDatasetId] = useState<string>();
  const endOfList = useRef<HTMLDivElement>(null);
  const { openConfirm, ConfirmModal } = useConfirm({
    title: t('common:action_confirm'),
    content: t('dataset:confirm_to_rebuild_embedding_tip'),
    type: 'delete'
  });
  const isDataset = category === 'dataset';

  const issuesQuery = useInfiniteQuery({
    queryKey: ['modelIssues', teamId, category, 'list'],
    queryFn: ({ pageParam = 0 }) =>
      getModelIssues({ category, offset: pageParam, pageSize, withResourceDetails: true }),
    getNextPageParam: ({ list, total }, pages) => {
      const offset = pages.reduce((sum, page) => sum + page.list.length, 0);
      return list.length > 0 && offset < total ? offset : undefined;
    }
  });
  const replace = useMutation({ mutationFn: postReplacePersonalModelReferences });
  const [updatingList, setUpdatingList] = useState(false);
  const busy = replace.isLoading || updatingList;
  const { data, hasNextPage, isError, isFetching, fetchNextPage } = issuesQuery;
  const canSubmit = selection.size > 0 && !busy && !isError;
  const resources = useMemo(() => {
    const rows = data?.pages.flatMap((page) => page.list) ?? [];
    return [...new Map(rows.map((resource) => [resource.id, resource])).values()];
  }, [data]);
  const [previousData, setPreviousData] = useState<typeof data>();

  // 追加保留已加载行的选择，刷新后只提交当前列表仍提供的槽位。
  if (data !== previousData) {
    setPreviousData(data);
    if (data && selection.size > 0) {
      const next: PersonalReplacementSelection = new Map();
      for (const resource of resources) {
        const selected = selection.get(resource.id);
        if (!selected) continue;

        const availableKeys = new Set(
          resource.issues
            .filter((issue) => getPersonalReplacementModelType(category, issue))
            .map(modelIssueKey)
        );
        const valid = new Map([...selected].filter(([key]) => availableKeys.has(key)));
        if (valid.size > 0) next.set(resource.id, valid);
      }
      setSelection(next);
    }
  }

  useEffect(() => {
    const target = endOfList.current;
    if (!target || !hasNextPage || busy || isFetching || isError) return;

    // 每页落地后重新观察，确认底部仍在可视范围内才继续加载。
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) void fetchNextPage({ cancelRefetch: false });
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [busy, fetchNextPage, hasNextPage, isError, isFetching]);

  const appCounts = useQueries({
    queries: (isDataset ? (data?.pages ?? []) : []).flatMap(({ list: resources }) => {
      if (resources.length === 0) return [];
      const datasetIds = resources.map(({ id }) => id);
      return {
        queryKey: ['modelIssues', teamId, 'dataset', 'appCounts', datasetIds],
        queryFn: async () => {
          // 按已加载的页查询，复用知识库列表接口的 Owner 计数权限。
          const { list } = await getDatasetsV2({ datasetIds, withAppCount: true });
          return list.map(({ _id, appCount }) => [_id, appCount] as const);
        }
      };
    })
  });
  const relatedCounts = new Map(appCounts.flatMap(({ data }) => data ?? []));

  // 向量重建确认可能跨越列表刷新，提交时读取弹窗当前的选择。
  const submit = useMemoizedFn(async () => {
    if (!canSubmit) return;
    setUpdatingList(true);
    const body = buildPersonalReplacement(category, selection);
    try {
      const result = await replace.mutateAsync(body);
      setFailures(result.failedItems);
      setSelection(new Map());
      toast({
        status: result.completed ? 'success' : 'error',
        title: result.completed
          ? t('config_model:replace_success')
          : t('config_model:replace_failed'),
        ...(result.error && { description: t(result.error) })
      });
      onReplaced();
      const refreshed = await issuesQuery.refetch();
      if (result.completed && !refreshed.isError && refreshed.data?.pages[0]?.total === 0)
        onClose();
    } catch (error) {
      toast({
        status: 'error',
        title: t('config_model:replace_failed'),
        description: getErrText(error)
      });
    } finally {
      setUpdatingList(false);
    }
  });

  const onSubmit = () => {
    if (!canSubmit) return;
    const rebuildsIndex =
      isDataset &&
      [...selection.values()].some((row) =>
        [...row.values()].some(({ slot }) => slot === 'embedding')
      );
    if (rebuildsIndex) {
      openConfirm({
        onConfirm: () => {
          void submit();
        }
      })();
      return;
    }
    void submit();
  };

  return (
    <>
      <MyModal
        title={t('config_model:replace_entry')}
        size={'lg'}
        aria-label={t('config_model:replace_entry')}
        isCentered
        maxH={'min(646px, 90dvh)'}
        borderRadius={'10px'}
        closeOnOverlayClick={false}
        closeOnEsc={!busy}
        onClose={busy ? undefined : onClose}
        isLoading={issuesQuery.isLoading}
        headerStyles={{ px: [4, 8] }}
        bodyStyles={{ px: [4, 8], pt: 0, pb: 0, overflow: 'auto' }}
        footerStyles={{ align: 'center', flexWrap: 'wrap', pt: 6 }}
        footer={
          <>
            {!isDataset && (
              <Flex
                align={'center'}
                gap={1}
                minW={0}
                mr={'auto'}
                color={'myGray.500'}
                fontSize={'sm'}
                lineHeight={'20px'}
                letterSpacing={'0.25px'}
              >
                <MyIcon name={'infoRounded'} w={'16px'} h={'16px'} flexShrink={0} />
                <Text>{t('config_model:personal_publish_tip')}</Text>
              </Flex>
            )}
            <Flex ml={'auto'} gap={3} flexShrink={0}>
              <Button
                minW={'64px'}
                size={'sm'}
                variant={'whiteBase'}
                onClick={onClose}
                isDisabled={busy}
              >
                {t('common:Cancel')}
              </Button>
              <Button
                minW={'64px'}
                size={'sm'}
                isLoading={busy}
                isDisabled={!busy && !canSubmit}
                onClick={onSubmit}
              >
                {isDataset ? t('config_model:replace_action') : t('config_model:personal_publish')}
              </Button>
            </Flex>
          </>
        }
      >
        {isError && resources.length === 0 ? (
          <Button variant={'link'} my={8} onClick={() => issuesQuery.refetch()}>
            {t('config_model:replace_impact_retry')}
          </Button>
        ) : resources.length > 0 ? (
          <>
            <Box position={'sticky'} top={0} pt={6} zIndex={1} bg={'white'}>
              <Grid
                templateColumns={columns}
                alignItems={'center'}
                gap={3}
                minH={'40px'}
                px={3}
                bg={'myGray.100'}
                borderRadius={'md'}
                color={'myGray.600'}
                fontSize={'sm'}
                fontWeight={'medium'}
              >
                <Text>{t('config_model:replace_source')}</Text>
                <Text>{t('config_model:replace_target')}</Text>
              </Grid>
            </Box>
            {resources.map((resource) => {
              const selected = selection.get(resource.id);
              return (
                <ModelIssueResource
                  key={resource.id}
                  category={category}
                  resource={resource}
                  relatedCount={relatedCounts.get(resource.id)}
                  onShowRelated={() => setRelatedDatasetId(resource.id)}
                  selection={selected}
                  disabled={busy || (!selected && selection.size >= maxPersonalReplacementItems)}
                  failure={failures?.find(({ id }) => id === resource.id)?.reason}
                  onSelect={(issue, to) =>
                    setSelection((current) =>
                      selectPersonalReplacement({
                        selection: current,
                        category,
                        resourceId: resource.id,
                        issue,
                        to
                      })
                    )
                  }
                />
              );
            })}
            {selection.size >= maxPersonalReplacementItems && (
              <Text pt={3} color={'myGray.600'}>
                {t('config_model:personal_selection_limit', { count: maxPersonalReplacementItems })}
              </Text>
            )}
            {issuesQuery.isFetchingNextPage && (
              <Text
                role={'status'}
                py={2}
                textAlign={'center'}
                fontSize={'xs'}
                color={'myGray.500'}
              >
                {t('common:is_requesting')}
              </Text>
            )}
            {isError && (
              <Button variant={'link'} my={4} onClick={() => issuesQuery.refetch()}>
                {t('config_model:replace_impact_retry')}
              </Button>
            )}
            {hasNextPage && <div ref={endOfList} style={{ height: 1 }} aria-hidden />}
          </>
        ) : (
          <Text py={8} textAlign={'center'} color={'myGray.500'}>
            {t('config_model:replace_no_all_models')}
          </Text>
        )}
      </MyModal>
      <ConfirmModal />
      {relatedDatasetId && (
        <RelatedDatasetAppsModal
          key={relatedDatasetId}
          datasetId={relatedDatasetId}
          onClose={() => setRelatedDatasetId(undefined)}
        />
      )}
    </>
  );
};

type ModelIssue = ModelIssueResourceItem['issues'][number];

const ModelIssueResource = ({
  category,
  resource,
  relatedCount,
  selection,
  disabled,
  failure,
  onShowRelated,
  onSelect
}: {
  category: ModelIssueCategory;
  resource: ModelIssueResourceItem;
  relatedCount?: number;
  selection: ReturnType<PersonalReplacementSelection['get']>;
  disabled: boolean;
  failure?: string;
  onShowRelated?: () => void;
  onSelect: (issue: ModelIssue, to: string) => void;
}) => {
  const { t } = useSafeTranslation();
  const isDataset = category === 'dataset';
  const publishedVersionName = t(resource.publishedVersionName);
  const relatedAppsText =
    relatedCount === undefined
      ? undefined
      : t('config_model:personal_related_app_count', { count: relatedCount });
  const selectedSources = new Set<string>();
  const selectedTargets = new Set<string>();
  for (const { from, to } of selection?.values() ?? []) {
    selectedSources.add(from);
    selectedTargets.add(to);
  }
  const orderedIssues = [...resource.issues].sort(
    (a, b) => statusOrder[a.status] - statusOrder[b.status]
  );
  const href = isDataset
    ? { pathname: '/dataset/detail', query: { datasetId: resource.id } }
    : { pathname: '/app/detail', query: { appId: resource.id, version: 'published' } };

  return (
    <Box
      as={'section'}
      px={3}
      pt={3}
      pb={2}
      borderBottom={'1px solid'}
      borderColor={'myGray.200'}
      sx={{ '&:last-of-type': { borderBottomWidth: 0 } }}
    >
      <Flex alignItems={'center'} gap={2} mb={3} flexWrap={['wrap', 'nowrap']}>
        <Flex
          alignItems={'center'}
          gap={2}
          flex={[isDataset ? '1 1 auto' : '1 1 10rem', 1]}
          minW={0}
        >
          <Avatar
            src={
              resource.avatar ||
              (isDataset ? 'core/dataset/commonDatasetColor' : 'core/app/type/workflow')
            }
            w={6}
            h={6}
            borderRadius={'sm'}
            overflow={'hidden'}
            flexShrink={0}
          />
          <MyTooltip label={resource.name} showOnlyWhenOverflow>
            <Text isTruncated fontSize={'md'} fontWeight={'medium'} minW={0}>
              {resource.name}
            </Text>
          </MyTooltip>
          {!isDataset && publishedVersionName && (
            <MyTooltip label={publishedVersionName} showOnlyWhenOverflow>
              <Text isTruncated minW={0} maxW={'50%'} fontSize={'sm'} color={'myGray.500'}>
                {publishedVersionName}
              </Text>
            </MyTooltip>
          )}
          {isDataset && resource.datasetDataCount !== undefined && (
            <Text
              color={'myGray.500'}
              fontSize={'sm'}
              fontWeight={'normal'}
              flexShrink={0}
              whiteSpace={'nowrap'}
            >
              {t('config_model:personal_dataset_data_count', { count: resource.datasetDataCount })}
            </Text>
          )}
          {isDataset &&
            relatedCount !== undefined &&
            (relatedCount > 0 ? (
              <Button
                variant={'link'}
                fontSize={'sm'}
                color={'myGray.600'}
                fontWeight={'medium'}
                flexShrink={0}
                textDecoration={'underline'}
                onClick={onShowRelated}
              >
                {relatedAppsText}
              </Button>
            ) : (
              <Text
                as={'span'}
                fontSize={'sm'}
                color={'myGray.600'}
                fontWeight={'medium'}
                flexShrink={0}
                whiteSpace={'nowrap'}
              >
                {relatedAppsText}
              </Text>
            ))}
        </Flex>
        <Button
          as={Link}
          href={href}
          target={'_blank'}
          rel={'noopener'}
          variant={'link'}
          color={'primary.700'}
          fontSize={'sm'}
          ml={'auto'}
          flexShrink={0}
        >
          {t(viewResourceText[category])}
        </Button>
      </Flex>
      <Flex direction={'column'} gap={2}>
        {orderedIssues.map((issue, index) => {
          const key = modelIssueKey(issue);
          const selected = selection?.get(key)?.to;
          const modelType = getPersonalReplacementModelType(category, issue);
          const hasUnknownStatusOrSlot =
            issue.status === UNKNOWN_ENUM_VALUE || (isDataset && !issue.slot);
          const { name, color } = getReplacementSourceDisplay(
            {
              modelId: issue.modelId,
              name:
                issue.name ??
                (issue.status === 'invalid' && !hasUnknownStatusOrSlot
                  ? t('config_model:personal_model_deleted')
                  : issue.modelId)
            },
            t
          );
          const slot = issue.slot && t(slotText[issue.slot]);
          return (
            <Grid
              key={isDataset && !issue.slot ? `unresolved:${key}:${index}` : key}
              templateColumns={columns}
              alignItems={'center'}
              gap={3}
            >
              <Flex alignItems={'center'} pl={[0, 8]} minW={0} gap={2}>
                <MyTooltip label={name} showOnlyWhenOverflow>
                  <Text
                    isTruncated
                    fontSize={'md'}
                    minW={0}
                    color={color ?? 'myGray.900'}
                    fontWeight={'medium'}
                  >
                    {name}
                  </Text>
                </MyTooltip>
                {issue.status !== UNKNOWN_ENUM_VALUE && (
                  <Box
                    as={'span'}
                    px={2}
                    py={1}
                    borderRadius={'sm'}
                    fontSize={'10px'}
                    lineHeight={'14px'}
                    color={'red.600'}
                    bg={'red.50'}
                    flexShrink={0}
                    whiteSpace={'nowrap'}
                  >
                    {t(statusText[issue.status])}
                  </Box>
                )}
              </Flex>
              {modelType ? (
                <AIModelSelector
                  aria-label={t('config_model:personal_target_for', {
                    resource: resource.name,
                    model: slot ? `${slot} · ${name}` : name
                  })}
                  modelType={modelType}
                  value={selected}
                  w={'100%'}
                  minW={0}
                  h={'40px'}
                  placeholder={t('config_model:replace_select_target')}
                  canBeUnset={!!selected}
                  unsetLabel={t('config_model:replace_select_target')}
                  vision={issue.slot === 'vlm'}
                  audio={issue.slot === 'audio'}
                  video={issue.slot === 'video'}
                  requireTtsVoice={modelType === ModelTypeEnum.tts}
                  singleColumn={modelType === ModelTypeEnum.embedding}
                  filterModel={(model) =>
                    model.modelId !== issue.modelId &&
                    !selectedSources.has(model.modelId) &&
                    (issue.status !== 'upcoming_deprecation' || !model.isUpcomingDeprecation)
                  }
                  isDisabled={disabled || selectedTargets.has(issue.modelId)}
                  onChange={(to) => onSelect(issue, String(to))}
                />
              ) : !hasUnknownStatusOrSlot ? (
                <Text color={'myGray.500'} fontSize={'sm'}>
                  {t('config_model:personal_unknown_model_type')}
                </Text>
              ) : null}
            </Grid>
          );
        })}
      </Flex>
      {failure && (
        <Text mt={2} fontSize={'sm'} color={'red.600'} role="status">
          {t(failure)}
        </Text>
      )}
    </Box>
  );
};

export default PersonalModelReplaceModal;
