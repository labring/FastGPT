import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useUnmountedRef } from 'ahooks';
import {
  Box,
  Button,
  Flex,
  Grid,
  HStack,
  IconButton,
  Skeleton,
  Text,
  Tab,
  TabList,
  TabPanel,
  TabPanels,
  Tabs
} from '@chakra-ui/react';
import Badge from '@/components/Badge';
import AIModelSelector from '@/components/Select/AIModelSelector';
import {
  resolveModelSelectorProviders,
  sortModelSelectorModels
} from '@/components/Select/AIModelSelector.utils';
import DeprecationTag from '@/components/core/ai/DeprecationTag';
import {
  getInvalidModelImpactExists,
  getInvalidModelImpactSummary,
  getModelImpactExists,
  getModelImpactSummary,
  getModelReferenceSources,
  postReplaceModelReferences
} from '@/web/core/ai/model/api';
import { useModelQuery } from '@/web/core/ai/model/useModelQuery';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { HUGGING_FACE_ICON } from '@fastgpt/global/common/system/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { ModelTypeEnum, modelTypeList } from '@fastgpt/global/core/ai/constants';
import {
  formatModelProviders,
  getModelProviderFromCache,
  getModelProviderListFromCache
} from '@fastgpt/global/core/ai/model/provider';
import {
  ReplaceModelReferencesBodySchema,
  type ModelImpactItem,
  type ModelImpactSummaryResponse,
  type ModelReferenceSourcesResponse,
  type ReplaceModelReferencesBody
} from '@fastgpt/global/openapi/core/ai/model/references';
import Avatar from '@fastgpt/web/components/common/Avatar';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MultipleRowSelect from '@fastgpt/web/components/common/MySelect/MultipleRowSelect';
import type { ListItemType } from '@fastgpt/web/components/common/MySelect/type';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';

type ReplaceTab = 'all' | 'invalid' | 'disabled' | 'upcoming';
type BadgeTab = Exclude<ReplaceTab, 'all'>;
export type ModelReferenceBadges = Record<BadgeTab, boolean>;
type InvalidTargets = Extract<ReplaceModelReferencesBody, { mode: 'invalid' }>['replacements'];
type ReplacementRow = {
  id: string;
  sourceModelId?: string;
  targetModelId?: string;
};

const badgeTabOrder: BadgeTab[] = ['invalid', 'disabled', 'upcoming'];

/** 拉取源模型并调用两条 exists 接口检查后三个 Tab 是否有待替换条目。 */
export const loadModelReferenceStatus = async () => {
  const sources = await getModelReferenceSources();
  const disabledIds = sources.models
    .filter(({ isActive }) => isActive === false)
    .map(({ modelId }) => modelId);
  const upcomingIds = sources.models
    .filter(({ isActive, isUpcomingDeprecation }) => isActive !== false && isUpcomingDeprecation)
    .map(({ modelId }) => modelId);
  const [invalidRes, disabledRes, upcomingRes] = await Promise.all([
    getInvalidModelImpactExists(),
    disabledIds.length ? getModelImpactExists({ modelIds: disabledIds }) : { exists: false },
    upcomingIds.length ? getModelImpactExists({ modelIds: upcomingIds }) : { exists: false }
  ]);
  const badges: ModelReferenceBadges = {
    invalid: invalidRes.exists,
    disabled: disabledRes.exists,
    upcoming: upcomingRes.exists
  };
  return {
    sources,
    disabledIds,
    upcomingIds,
    badges,
    hasAnyBadge: badges.invalid || badges.disabled || badges.upcoming
  };
};
export type ModelReferenceStatus = Awaited<ReturnType<typeof loadModelReferenceStatus>>;
type Submission =
  | { status: 'submitting' }
  | {
      status: 'refreshing';
      completed: boolean;
      previousStatus: ModelReferenceStatus;
      previousSpecificData?: ModelImpactSummaryResponse;
      previousInvalidData?: ModelImpactSummaryResponse;
    }
  | { status: 'closing' };

const invalidFields = [
  { key: 'llmModelId', type: ModelTypeEnum.llm },
  { key: 'embeddingModelId', type: ModelTypeEnum.embedding },
  { key: 'ttsModelId', type: ModelTypeEnum.tts },
  { key: 'rerankModelId', type: ModelTypeEnum.rerank }
] as const;

const getTypeLabel = (type: ModelTypeEnum) =>
  modelTypeList.find(({ value }) => value === type)?.label ?? type;
const gridColumns = 'minmax(0, 5fr) minmax(0, 7fr)';

const getTargetOptions = ({
  models,
  source,
  selectedSources
}: {
  models: ModelReferenceSourcesResponse['models'];
  source: ModelReferenceSourcesResponse['models'][number];
  selectedSources: ReadonlySet<string>;
}) =>
  models
    .filter(
      ({ type, modelId }) =>
        type === source.type && modelId !== source.modelId && !selectedSources.has(modelId)
    )
    .map(({ name, modelId }) => ({ label: name, value: modelId }));

const getSelectedTargetIds = (rows: ReplacementRow[]) =>
  rows.flatMap(({ targetModelId }) => (targetModelId ? [targetModelId] : []));

/** 替换团队模型引用。提交后刷新影响范围，按最新红点决定是否关闭弹窗。 */
export default function ReplaceModelsModal({
  statusQuery,
  onClose,
  onSubmitted
}: {
  statusQuery: ReturnType<typeof useModelQuery<ModelReferenceStatus>>;
  onClose: () => void;
  onSubmitted: () => void;
}) {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const [selectedTab, setSelectedTab] = useState<ReplaceTab>();
  const replaceTabs: { value: ReplaceTab; label: string }[] = [
    { value: 'all', label: t('config_model:replace_all_tab') },
    { value: 'invalid', label: t('config_model:replace_invalid_tab') },
    { value: 'disabled', label: t('config_model:replace_disabled_tab') },
    { value: 'upcoming', label: t('config_model:replace_upcoming_tab') }
  ];

  // 弹窗和入口共享同一请求，包括加载、失败重试与目录结果。
  const { data: status, previousData, loading: statusLoading } = statusQuery;
  const visibleStatus = status ?? previousData;
  // 红点查询失败时仍按最近一次目录刷新当前页签。提交和自动关闭只使用新状态。
  const impactStatus = status ?? (statusQuery.error ? previousData : undefined);
  const sources = visibleStatus?.sources;
  const badges = visibleStatus?.badges;
  const activeTab: ReplaceTab =
    selectedTab ?? (badges ? (badgeTabOrder.find((tab) => badges[tab]) ?? 'all') : 'all');

  const [allRows, setAllRows] = useState<ReplacementRow[]>(() => [{ id: getNanoid() }]);
  const [invalidTargets, setInvalidTargets] = useState<Partial<InvalidTargets>>({});
  const [disabledTargets, setDisabledTargets] = useState<Record<string, string | undefined>>({});
  const [upcomingTargets, setUpcomingTargets] = useState<Record<string, string | undefined>>({});
  const [submission, setSubmission] = useState<Submission>();
  const submitLock = useRef(false);
  const isUnmounted = useUnmountedRef();
  const submitting = submission !== undefined;

  const { openConfirm, ConfirmModal } = useConfirm({
    title: t('common:action_confirm'),
    content: t('dataset:confirm_to_rebuild_embedding_tip'),
    type: 'delete'
  });

  const title = t('config_model:replace_modal_title');
  const targetPlaceholder = t('config_model:replace_select_target');
  const modelsById = useMemo(
    () => new Map(sources?.models.map((model) => [model.modelId, model])),
    [sources?.models]
  );

  const selectedAllModelIds = allRows.flatMap(({ sourceModelId }) =>
    sourceModelId ? [sourceModelId] : []
  );
  const selectedAllSources = new Set(selectedAllModelIds);
  const selectedAllTargets = getSelectedTargetIds(allRows);
  const specificIds =
    activeTab === 'all'
      ? selectedAllModelIds
      : activeTab === 'disabled'
        ? impactStatus?.disabledIds
        : activeTab === 'upcoming'
          ? impactStatus?.upcomingIds
          : undefined;
  const specificIdsKey = specificIds?.join(',') ?? '';
  const readSpecificSummary = useCallback(
    () => getModelImpactSummary({ modelIds: specificIdsKey.split(',') }),
    [specificIdsKey]
  );
  const specificQuery = useModelQuery({
    enabled: !!impactStatus && !!specificIdsKey,
    queryKey: `model-reference-summary:${activeTab}:${specificIdsKey}`,
    observeCatalog: false,
    read: readSpecificSummary
  });
  const invalidQuery = useModelQuery({
    enabled: !!impactStatus && activeTab === 'invalid',
    queryKey: 'model-reference-invalid-summary',
    observeCatalog: false,
    read: getInvalidModelImpactSummary
  });
  const impactQuery = activeTab === 'invalid' ? invalidQuery : specificQuery;
  const displaySpecificData =
    specificQuery.data ??
    (submission?.status === 'refreshing' ? submission.previousSpecificData : undefined);
  const displayInvalidData =
    invalidQuery.data ??
    (submission?.status === 'refreshing' ? submission.previousInvalidData : undefined);
  const impactById = new Map(displaySpecificData?.items.map((item) => [item.modelId, item]));
  const invalidNeedsEmbedding = (displayInvalidData?.embeddingDatasetCount ?? 0) > 0;
  const displaySpecificIds =
    specificIds ??
    (submitting
      ? activeTab === 'disabled'
        ? visibleStatus?.disabledIds
        : activeTab === 'upcoming'
          ? visibleStatus?.upcomingIds
          : undefined
      : undefined);

  const fixedRows: ReplacementRow[] =
    activeTab === 'disabled' || activeTab === 'upcoming'
      ? (displaySpecificIds ?? []).flatMap((modelId) => {
          const expectedStatus = activeTab === 'disabled' ? 'disabled' : 'upcoming_deprecation';
          if (impactById.get(modelId)?.status !== expectedStatus) return [];
          const targetModelId =
            activeTab === 'disabled' ? disabledTargets[modelId] : upcomingTargets[modelId];
          const target = targetModelId ? modelsById.get(targetModelId) : undefined;
          return [
            {
              id: modelId,
              sourceModelId: modelId,
              targetModelId:
                target?.isActive !== false &&
                (activeTab !== 'upcoming' || !target?.isUpcomingDeprecation)
                  ? target?.modelId
                  : undefined
            }
          ];
        })
      : [];

  const buildSpecificBody = ({
    rows,
    mode
  }: {
    rows: ReplacementRow[];
    mode: Exclude<ReplaceModelReferencesBody['mode'], 'invalid'>;
  }): ReplaceModelReferencesBody | undefined => {
    const replacements = rows.flatMap(({ sourceModelId, targetModelId }) =>
      sourceModelId && targetModelId ? [{ sourceModelId, targetModelId }] : []
    );
    return ReplaceModelReferencesBodySchema.safeParse({
      mode,
      replacements
    }).data;
  };

  const body: ReplaceModelReferencesBody | undefined = (() => {
    if (!status || impactQuery.loading || impactQuery.error) return undefined;
    if (activeTab === 'invalid') {
      if (!invalidQuery.data?.items.length) return undefined;
      const { embeddingModelId, ...otherTargets } = invalidTargets;
      if (invalidNeedsEmbedding && !embeddingModelId) return undefined;
      return ReplaceModelReferencesBodySchema.safeParse({
        mode: 'invalid',
        replacements: invalidNeedsEmbedding ? invalidTargets : otherTargets
      }).data;
    }
    return buildSpecificBody({
      rows: activeTab === 'all' ? allRows : fixedRows,
      mode: activeTab === 'all' ? 'specific' : activeTab
    });
  })();

  if (
    submission?.status === 'refreshing' &&
    !statusLoading &&
    status !== submission.previousStatus &&
    !impactQuery.loading
  ) {
    const canClose = submission.completed && status?.hasAnyBadge === false && !impactQuery.error;
    setSubmission(canClose ? { status: 'closing' } : undefined);
  }
  useEffect(() => {
    if (!submission) submitLock.current = false;
    if (submission?.status === 'closing') onClose();
  }, [submission, onClose]);

  const submit = async (payload: ReplaceModelReferencesBody) => {
    if (!status || submitLock.current) return;
    submitLock.current = true;
    setSelectedTab(activeTab);
    setSubmission({ status: 'submitting' });
    let completed = false;
    let description: unknown;
    try {
      const result = await postReplaceModelReferences(payload);
      completed = result.completed;
      description = result.error;
    } catch (error) {
      description = getErrText(error);
    }
    if (isUnmounted.current) return;
    toast({
      status: completed ? 'success' : 'error',
      title: completed ? t('config_model:replace_success') : t('config_model:replace_failed'),
      description: typeof description === 'string' ? description : undefined
    });
    setSubmission({
      status: 'refreshing',
      completed,
      previousStatus: status,
      previousSpecificData: specificQuery.data,
      previousInvalidData: invalidQuery.data
    });
    onSubmitted();
  };

  const onReplace = async () => {
    if (!status || !body || submitting) return;
    const includesEmbedding =
      body.mode === 'invalid'
        ? invalidNeedsEmbedding
        : body.replacements.some(
            ({ sourceModelId }) => modelsById.get(sourceModelId)?.type === ModelTypeEnum.embedding
          );
    if (includesEmbedding) {
      openConfirm({
        onConfirm: () => {
          // 确认后立即关闭二次弹窗，由主弹窗「替换」按钮独占提交与刷新期 loading。
          void submit(body);
        }
      })();
    } else {
      await submit(body);
    }
  };

  const tabsContainerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = tabsContainerRef.current;
    if (!node) return;
    if (submitting) {
      node.setAttribute('inert', '');
    } else {
      node.removeAttribute('inert');
    }
  }, [submitting, sources]);

  const renderFixedRowsPanel = ({
    rows,
    impactById,
    loading,
    error,
    onRetry,
    emptyText,
    tag,
    onTargetChange
  }: {
    rows: ReplacementRow[];
    impactById: Map<string, ModelImpactItem>;
    loading: boolean;
    error: unknown;
    onRetry: () => void;
    emptyText: string;
    tag: 'disabled' | 'upcoming';
    onTargetChange: (sourceModelId: string, targetModelId: string) => void;
  }) => {
    if (!sources) return null;
    if (loading) return <MyBox isLoading h="100%" minH="160px" />;
    if (error) {
      return (
        <Button variant="link" isDisabled={submitting} onClick={onRetry}>
          {t('config_model:replace_impact_retry')}
        </Button>
      );
    }
    if (!rows.length) {
      return (
        <EmptyTip
          mt={0}
          h="100%"
          justifyContent="center"
          py={6}
          textGap={4}
          iconSize="72px"
          text={emptyText}
        />
      );
    }

    // 固定行只有设置了目标才进入本批替换。被其他行选为目标的源行暂时不能参与替换。
    const selectedSources = new Set(
      rows.flatMap(({ sourceModelId, targetModelId }) =>
        sourceModelId && targetModelId ? [sourceModelId] : []
      )
    );
    const selectedTargets = new Set(getSelectedTargetIds(rows));
    const targetModels =
      tag === 'upcoming'
        ? sources.models.filter(({ isUpcomingDeprecation }) => !isUpcomingDeprecation)
        : sources.models;

    return (
      <>
        <TableHeading
          left={t('config_model:replace_source')}
          right={t('config_model:replace_target')}
        />
        {rows.map(({ id, sourceModelId, targetModelId }) => {
          const source = sourceModelId ? modelsById.get(sourceModelId) : undefined;
          const count = sourceModelId ? impactById.get(sourceModelId) : undefined;
          if (!source || !sourceModelId) return null;
          return (
            <Grid
              key={id}
              templateColumns={gridColumns}
              gap={6}
              alignItems="center"
              px={3}
              py={2}
              borderBottom="1px solid"
              borderColor="myGray.200"
            >
              <Flex minW={0} align="center" gap={2.5}>
                <Avatar
                  flexShrink={0}
                  borderRadius="0"
                  src={source.avatar || HUGGING_FACE_ICON}
                  fallbackSrc={HUGGING_FACE_ICON}
                  w="1.5rem"
                />
                <Box minW={0} flex={1}>
                  <Flex align="center" gap={2}>
                    <MyTooltip label={source.name} showOnlyWhenOverflow shouldWrapChildren={false}>
                      <Text isTruncated fontSize="md" fontWeight="medium">
                        {source.name}
                      </Text>
                    </MyTooltip>
                    {tag === 'disabled' ? (
                      <MyTag flexShrink={0} colorSchema="red" fontSize="10px">
                        {t('config_model:replace_inactive')}
                      </MyTag>
                    ) : (
                      <DeprecationTag size="sm" />
                    )}
                  </Flex>
                  {count && (
                    <ImpactCounts appCount={count.appCount} datasetCount={count.datasetCount} />
                  )}
                </Box>
              </Flex>
              <Box minW={0}>
                <AIModelSelector
                  h="40px"
                  fontWeight="normal"
                  color={targetModelId ? 'myGray.900' : 'myGray.500'}
                  modelType={source.type}
                  requireTtsVoice={source.type === ModelTypeEnum.tts}
                  isDisabled={submitting || selectedTargets.has(sourceModelId)}
                  canBeUnset={Boolean(targetModelId)}
                  list={getTargetOptions({ models: targetModels, source, selectedSources })}
                  aria-label={targetPlaceholder}
                  placeholder={targetPlaceholder}
                  value={targetModelId}
                  onChange={(modelId) => {
                    if (!submitting) onTargetChange(sourceModelId, modelId);
                  }}
                />
              </Box>
            </Grid>
          );
        })}
      </>
    );
  };

  const allPanel = sources && (
    <>
      {allRows.length === 0 ? (
        <EmptyTip
          mt={0}
          pt={8}
          pb={4}
          textGap={4}
          iconSize="72px"
          text={t('config_model:replace_no_all_models')}
        />
      ) : (
        <>
          <TableHeading
            left={t('config_model:replace_source')}
            right={t('config_model:replace_target')}
          />
          {allRows.map(({ id, sourceModelId, targetModelId }) => {
            const source = sourceModelId ? modelsById.get(sourceModelId) : undefined;
            return (
              <Grid
                key={id}
                templateColumns={gridColumns}
                gap={6}
                alignItems="start"
                px={3}
                py={2}
                borderBottom="1px solid"
                borderColor="myGray.200"
              >
                <Box minW={0}>
                  <SourceModelSelector
                    sources={sources}
                    excludeModelIds={[
                      ...selectedAllModelIds.filter((selectedId) => selectedId !== sourceModelId),
                      ...selectedAllTargets
                    ]}
                    ariaLabel={t('config_model:replace_select_source')}
                    placeholder={t('config_model:replace_select_source')}
                    value={sourceModelId}
                    isDisabled={submitting}
                    onChange={(modelId) => {
                      if (submitting) return;
                      setAllRows((current) =>
                        current.map((row) =>
                          row.id === id
                            ? { ...row, sourceModelId: modelId, targetModelId: undefined }
                            : row
                        )
                      );
                    }}
                  />
                  {sourceModelId && !submitting && specificQuery.loading && (
                    <Skeleton h={4} w="155px" mt={1} />
                  )}
                  {sourceModelId &&
                    (specificQuery.loaded || (submitting && !!displaySpecificData)) && (
                      <ImpactCounts
                        appCount={impactById.get(sourceModelId)?.appCount ?? 0}
                        datasetCount={impactById.get(sourceModelId)?.datasetCount ?? 0}
                      />
                    )}
                </Box>
                <Flex minW={0} align="center" gap={2}>
                  <Box minW={0} flex={1}>
                    {source ? (
                      <AIModelSelector
                        h="40px"
                        fontWeight="normal"
                        color={targetModelId ? 'myGray.900' : 'myGray.500'}
                        modelType={source.type}
                        requireTtsVoice={source.type === ModelTypeEnum.tts}
                        isDisabled={submitting}
                        canBeUnset={Boolean(targetModelId)}
                        list={getTargetOptions({
                          models: sources.models,
                          source,
                          selectedSources: selectedAllSources
                        })}
                        aria-label={targetPlaceholder}
                        placeholder={targetPlaceholder}
                        value={targetModelId}
                        onChange={(modelId) => {
                          if (submitting) return;
                          setAllRows((current) =>
                            current.map((row) =>
                              row.id === id ? { ...row, targetModelId: modelId } : row
                            )
                          );
                        }}
                      />
                    ) : (
                      <Button
                        w="full"
                        h="40px"
                        justifyContent="space-between"
                        variant="whiteBase"
                        isDisabled
                      >
                        {targetPlaceholder}
                      </Button>
                    )}
                  </Box>
                  <IconButton
                    size="sm"
                    variant="ghost"
                    color="myGray.500"
                    _hover={{ color: 'red.600', bg: 'red.50' }}
                    icon={<MyIcon name="delete" w={4} />}
                    aria-label={t('config_model:replace_remove')}
                    isDisabled={submitting}
                    onClick={() => {
                      if (!submitting) {
                        setAllRows((current) => current.filter((row) => row.id !== id));
                      }
                    }}
                  />
                </Flex>
              </Grid>
            );
          })}
        </>
      )}
      {!!specificQuery.error && (
        <Button
          variant="link"
          size="sm"
          mt={2}
          isDisabled={submitting}
          onClick={specificQuery.refresh}
        >
          {t('config_model:replace_impact_retry')}
        </Button>
      )}
      <Button
        mt={3}
        w="full"
        h={9}
        variant="outline"
        color="primary.700"
        borderColor="primary.300"
        iconSpacing={1.5}
        leftIcon={<MyIcon name="common/addLight" w="14px" h="14px" display="block" />}
        isDisabled={submitting}
        onClick={() => {
          if (!submitting) {
            setAllRows((current) => [...current, { id: getNanoid() }]);
          }
        }}
      >
        {t('config_model:replace_add')}
      </Button>
    </>
  );

  const invalidPanel = sources && (
    <>
      {!submitting && (statusLoading || invalidQuery.loading) ? (
        <MyBox isLoading h="100%" minH="160px" />
      ) : !submitting && invalidQuery.error ? (
        <Button variant="link" isDisabled={submitting} onClick={invalidQuery.refresh}>
          {t('config_model:replace_impact_retry')}
        </Button>
      ) : !displayInvalidData?.items.length ? (
        <EmptyTip
          mt={0}
          h="100%"
          justifyContent="center"
          py={6}
          textGap={4}
          iconSize="72px"
          text={t('config_model:replace_no_invalid_models')}
        />
      ) : (
        <>
          <Box mb={2}>
            <ImpactCounts
              appCount={displayInvalidData.appCount}
              datasetCount={displayInvalidData.datasetCount}
            />
          </Box>
          <TableHeading
            left={t('config_model:replace_model_type')}
            right={t('config_model:replace_target')}
          />
          {invalidFields
            .filter(({ key }) => key !== 'embeddingModelId' || invalidNeedsEmbedding)
            .map(({ key, type }) => (
              <Grid
                key={key}
                templateColumns={gridColumns}
                alignItems="center"
                gap={6}
                px={3}
                py={3}
                borderBottom="1px solid"
                borderColor="myGray.200"
              >
                <Text fontWeight="medium">{t(getTypeLabel(type))}</Text>
                <AIModelSelector
                  h="40px"
                  fontWeight="normal"
                  color={invalidTargets[key] ? 'myGray.900' : 'myGray.500'}
                  modelType={type}
                  requireTtsVoice={type === ModelTypeEnum.tts}
                  isDisabled={submitting}
                  aria-label={`${t(getTypeLabel(type))} ${targetPlaceholder}`}
                  placeholder={targetPlaceholder}
                  value={invalidTargets[key]}
                  onChange={(id) => {
                    if (!submitting) {
                      setInvalidTargets((current) => ({ ...current, [key]: id }));
                    }
                  }}
                />
              </Grid>
            ))}
        </>
      )}
    </>
  );

  return (
    <>
      <MyModal
        size="lg"
        isCentered
        h="600px"
        maxH="80vh"
        borderRadius="10px"
        title={title}
        aria-label={title}
        // 仅首次无数据时展示弹窗级 loading；确认提交与提交后刷新仅在底部按钮展示 loading。
        isLoading={statusLoading && !sources}
        closeOnEsc={!submitting}
        closeOnOverlayClick={!submitting}
        showCloseButton={!submitting}
        onClose={submitting ? undefined : onClose}
        bodyStyles={{ pt: 2, overflow: 'hidden' }}
        footerStyles={{ align: 'center' }}
        footer={
          <>
            <Button
              minW="64px"
              size="sm"
              variant="whiteBase"
              onClick={onClose}
              isDisabled={submitting}
            >
              {t('common:Cancel')}
            </Button>
            <Button
              minW="64px"
              size="sm"
              isDisabled={!submitting && (!sources || !body)}
              isLoading={submitting}
              onClick={onReplace}
            >
              {t('config_model:replace_action')}
            </Button>
          </>
        }
      >
        <Text color="myGray.500" mb={6} flexShrink={0}>
          {t('config_model:replace_intro')}
        </Text>
        {!!statusQuery.error && (
          <Button
            variant="link"
            alignSelf="flex-start"
            flexShrink={0}
            isDisabled={submitting}
            onClick={statusQuery.refresh}
          >
            {t('config_model:replace_impact_retry')}
          </Button>
        )}
        {sources && (
          <div
            ref={tabsContainerRef}
            style={{ display: 'flex', flexDirection: 'column', flex: '1 1 0', minHeight: 0 }}
          >
            <Tabs
              display="flex"
              flexDirection="column"
              flex="1 1 0"
              minH={0}
              pointerEvents={submitting ? 'none' : undefined}
              aria-busy={submitting}
              colorScheme="primary"
              isFitted
              isLazy
              index={replaceTabs.findIndex(({ value }) => value === activeTab)}
              onChange={(index) => {
                if (!submitting) setSelectedTab(replaceTabs[index]?.value ?? 'all');
              }}
            >
              <TabList flexShrink={0} borderBottomWidth="1px" borderColor="myGray.250" mb={2}>
                {replaceTabs.map(({ value, label }) => {
                  const hasDot = value !== 'all' && !!badges?.[value];
                  return (
                    <Tab
                      key={value}
                      isDisabled={submitting}
                      fontSize="md"
                      fontWeight="medium"
                      color="myGray.500"
                      _selected={{ color: 'primary.700', borderColor: 'primary.600' }}
                    >
                      <Badge isDot dotSize="8px" count={hasDot ? 1 : 0}>
                        <Text as="span">{label}</Text>
                      </Badge>
                    </Tab>
                  );
                })}
              </TabList>
              <TabPanels flex="1 1 0" minH={0} overflowY="auto">
                <TabPanel p={0} h="100%">
                  {allPanel}
                </TabPanel>
                <TabPanel p={0} h="100%">
                  {invalidPanel}
                </TabPanel>
                <TabPanel p={0} h="100%">
                  {activeTab === 'disabled' &&
                    renderFixedRowsPanel({
                      rows: fixedRows,
                      impactById,
                      loading: !submitting && (statusLoading || specificQuery.loading),
                      error: submitting ? undefined : specificQuery.error,
                      onRetry: specificQuery.refresh,
                      emptyText: t('config_model:replace_no_disabled_models'),
                      tag: 'disabled',
                      onTargetChange: (sourceModelId, targetModelId) =>
                        setDisabledTargets((current) => ({
                          ...current,
                          [sourceModelId]: targetModelId
                        }))
                    })}
                </TabPanel>
                <TabPanel p={0} h="100%">
                  {activeTab === 'upcoming' &&
                    renderFixedRowsPanel({
                      rows: fixedRows,
                      impactById,
                      loading: !submitting && (statusLoading || specificQuery.loading),
                      error: submitting ? undefined : specificQuery.error,
                      onRetry: specificQuery.refresh,
                      emptyText: t('config_model:replace_no_upcoming_models'),
                      tag: 'upcoming',
                      onTargetChange: (sourceModelId, targetModelId) =>
                        setUpcomingTargets((current) => ({
                          ...current,
                          [sourceModelId]: targetModelId
                        }))
                    })}
                </TabPanel>
              </TabPanels>
            </Tabs>
          </div>
        )}
      </MyModal>
      <ConfirmModal />
    </>
  );
}

const TableHeading = ({ left, right }: { left: string; right: string }) => (
  <Grid
    templateColumns={gridColumns}
    gap={6}
    bg="myGray.100"
    borderRadius="md"
    color="myGray.600"
    fontWeight="medium"
    fontSize="xs"
    px={3}
    py={2.5}
  >
    <Box>{left}</Box>
    <Box pl={3}>{right}</Box>
  </Grid>
);

const ImpactCounts = ({ appCount, datasetCount }: { appCount: number; datasetCount: number }) => {
  const { t } = useSafeTranslation();
  return (
    <HStack spacing={3} mt={1} fontSize="xs" color="myGray.600">
      <Text>{t('config_model:replace_app_count', { count: appCount })}</Text>
      <Text>{t('config_model:replace_dataset_count', { count: datasetCount })}</Text>
    </HStack>
  );
};

const SourceModelSelector = ({
  sources,
  excludeModelIds,
  value,
  placeholder,
  ariaLabel,
  isDisabled,
  onChange
}: {
  sources: ModelReferenceSourcesResponse;
  excludeModelIds: string[];
  value?: string;
  placeholder: string;
  ariaLabel: string;
  isDisabled?: boolean;
  onChange: (modelId: string) => void;
}) => {
  const { t, i18n } = useSafeTranslation();
  const excludedSet = useMemo(() => new Set(excludeModelIds), [excludeModelIds]);
  const models = useMemo(
    () =>
      sortModelSelectorModels(sources.models.filter((model) => !excludedSet.has(model.modelId))),
    [excludedSet, sources.models]
  );
  const providerCache = useMemo(() => formatModelProviders(sources.providers), [sources.providers]);
  const providerIds = useMemo(
    () =>
      resolveModelSelectorProviders({
        models,
        providers: getModelProviderListFromCache(
          providerCache.ModelProviderListCache,
          i18n.language
        )
      }),
    [i18n.language, models, providerCache.ModelProviderListCache]
  );
  const selectedModel = models.find((model) => model.modelId === value);
  const list: ListItemType[] = useMemo(
    () =>
      providerIds.map((providerId) => {
        const provider = getModelProviderFromCache({
          cache: providerCache.ModelProviderMapCache,
          provider: providerId,
          language: i18n.language
        });
        return {
          value: providerId,
          label: (
            <Flex alignItems="center" py={1}>
              <Avatar src={provider.avatar || HUGGING_FACE_ICON} w="1rem" mr={2} />
              <Box>{provider.name}</Box>
            </Flex>
          ),
          children: models
            .filter((model) => model.provider === providerId)
            .map((model) => ({
              value: model.modelId,
              label: (
                <Flex alignItems="center" justifyContent="space-between" py={1} w="100%" minW={0}>
                  <Flex alignItems="center" flex="1 1 0" minW={0}>
                    <Avatar
                      flexShrink={0}
                      borderRadius="0"
                      mr={2}
                      src={model.avatar || HUGGING_FACE_ICON}
                      fallbackSrc={HUGGING_FACE_ICON}
                      w="1.2rem"
                    />
                    <MyTooltip label={model.name} showOnlyWhenOverflow shouldWrapChildren={false}>
                      <Text isTruncated minW={0}>
                        {model.name}
                      </Text>
                    </MyTooltip>
                  </Flex>
                  {model.isActive === false ? (
                    <MyTag flexShrink={0} ml={2} colorSchema="red" fontSize="10px">
                      {t('config_model:replace_inactive')}
                    </MyTag>
                  ) : model.isUpcomingDeprecation ? (
                    <Box flexShrink={0} ml={2}>
                      <DeprecationTag size="sm" />
                    </Box>
                  ) : null}
                </Flex>
              )
            }))
        };
      }),
    [i18n.language, models, providerCache.ModelProviderMapCache, providerIds, t]
  );

  return (
    <MultipleRowSelect
      label={
        selectedModel ? (
          <Flex alignItems="center" minW={0} w="100%">
            <Avatar
              flexShrink={0}
              borderRadius="0"
              mr={2}
              src={selectedModel.avatar || HUGGING_FACE_ICON}
              fallbackSrc={HUGGING_FACE_ICON}
              w="1.2rem"
            />
            <MyTooltip label={selectedModel.name} showOnlyWhenOverflow shouldWrapChildren={false}>
              <Text isTruncated minW={0}>
                {selectedModel.name}
              </Text>
            </MyTooltip>
          </Flex>
        ) : (
          placeholder
        )
      }
      list={list}
      value={selectedModel ? [selectedModel.provider, selectedModel.modelId] : []}
      placeholder={placeholder}
      rowMinWidth="160px"
      onSelect={(values) => {
        const modelId = values[1];
        if (isDisabled || !modelId || modelId === value) return;
        onChange(String(modelId));
      }}
      ButtonProps={{
        size: 'md',
        h: '40px',
        fontWeight: 'normal',
        color: selectedModel ? 'myGray.900' : 'myGray.500',
        whiteSpace: 'nowrap',
        isDisabled,
        'aria-label': ariaLabel
      }}
    />
  );
};
