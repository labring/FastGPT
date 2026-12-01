import { useCallback, useMemo, useRef, useState } from 'react';
import {
  Box,
  Button,
  Checkbox,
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
  const [invalidRes, upcomingRes] = await Promise.all([
    getInvalidModelImpactExists(),
    upcomingIds.length ? getModelImpactExists({ modelIds: upcomingIds }) : { exists: false }
  ]);
  // 停用模型是失效模型的子集：仅在存在失效引用时再确认其中是否包含已停用模型。
  const disabledRes =
    invalidRes.exists && disabledIds.length
      ? await getModelImpactExists({ modelIds: disabledIds })
      : { exists: false };
  const badges: ModelReferenceBadges = {
    invalid: invalidRes.exists,
    disabled: disabledRes.exists,
    upcoming: upcomingRes.exists
  };
  return {
    sources,
    badges,
    hasAnyBadge: badges.invalid || badges.disabled || badges.upcoming
  };
};
export type ModelReferenceStatus = Awaited<ReturnType<typeof loadModelReferenceStatus>>;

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

/** 按所有/已失效/已停用/即将下架四个 Tab 完成团队模型引用替换，提交结束时刷新模型页面。 */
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
  const { data: status, loading: statusLoading } = statusQuery;
  const sources = status?.sources;
  const badges = status?.badges;
  const activeTab: ReplaceTab =
    selectedTab ?? (badges ? (badgeTabOrder.find((tab) => badges[tab]) ?? 'all') : 'all');

  const invalidQuery = useModelQuery({
    enabled: !!sources && (activeTab === 'invalid' || activeTab === 'disabled'),
    queryKey: 'model-reference-invalid-summary',
    observeCatalog: false,
    read: getInvalidModelImpactSummary
  });

  const upcomingIds = useMemo(
    () =>
      sources?.models
        .filter(
          ({ isActive, isUpcomingDeprecation }) => isActive !== false && isUpcomingDeprecation
        )
        .map(({ modelId }) => modelId) ?? [],
    [sources?.models]
  );
  const upcomingIdsKey = upcomingIds.join(',');
  const readUpcomingSummary = useCallback(
    () => getModelImpactSummary({ modelIds: upcomingIdsKey.split(',') }),
    [upcomingIdsKey]
  );
  const upcomingQuery = useModelQuery({
    enabled: activeTab === 'upcoming' && !!upcomingIdsKey,
    queryKey: `model-reference-upcoming-summary:${upcomingIdsKey}`,
    observeCatalog: false,
    read: readUpcomingSummary
  });

  const [allRows, setAllRows] = useState<ReplacementRow[]>(() => [{ id: getNanoid() }]);
  const [invalidTargets, setInvalidTargets] = useState<Partial<InvalidTargets>>({});
  const [disabledTargets, setDisabledTargets] = useState<Record<string, string | undefined>>({});
  const [upcomingTargets, setUpcomingTargets] = useState<Record<string, string | undefined>>({});
  const [disableSourceModels, setDisableSourceModels] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const submitLock = useRef(false);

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

  const invalidImpactById = useMemo(
    () => new Map(invalidQuery.data?.items.map((item) => [item.modelId, item])),
    [invalidQuery.data?.items]
  );
  const upcomingImpactById = useMemo(
    () => new Map(upcomingQuery.data?.items.map((item) => [item.modelId, item])),
    [upcomingQuery.data?.items]
  );

  const disabledRows = useMemo(
    () =>
      (sources?.models ?? [])
        .filter(({ modelId, isActive }) => isActive === false && invalidImpactById.has(modelId))
        .map(({ modelId }) => ({
          id: modelId,
          sourceModelId: modelId,
          targetModelId: disabledTargets[modelId]
        })),
    [disabledTargets, invalidImpactById, sources?.models]
  );

  const upcomingRows = useMemo(
    () =>
      (sources?.models ?? [])
        .filter(
          ({ modelId, isActive, isUpcomingDeprecation }) =>
            isActive !== false && isUpcomingDeprecation && upcomingImpactById.has(modelId)
        )
        .map(({ modelId }) => ({
          id: modelId,
          sourceModelId: modelId,
          targetModelId: upcomingTargets[modelId]
        })),
    [sources?.models, upcomingImpactById, upcomingTargets]
  );

  const buildSpecificBody = (
    rows: ReplacementRow[],
    shouldDisableSources: boolean
  ): ReplaceModelReferencesBody | undefined => {
    const replacements = rows.flatMap(({ sourceModelId, targetModelId }) =>
      sourceModelId && targetModelId ? [{ sourceModelId, targetModelId }] : []
    );
    return ReplaceModelReferencesBodySchema.safeParse({
      mode: 'specific',
      replacements,
      disableSourceModels: shouldDisableSources
    }).data;
  };

  const body: ReplaceModelReferencesBody | undefined = (() => {
    if (!sources) return undefined;
    if (activeTab === 'invalid') {
      if (!invalidQuery.data?.items.length) return undefined;
      return ReplaceModelReferencesBodySchema.safeParse({
        mode: 'invalid',
        replacements: invalidTargets
      }).data;
    }
    if (activeTab === 'all') return buildSpecificBody(allRows, disableSourceModels);
    if (activeTab === 'disabled') return buildSpecificBody(disabledRows, false);
    return buildSpecificBody(upcomingRows, disableSourceModels);
  })();

  const submit = async (payload: ReplaceModelReferencesBody) => {
    if (submitLock.current) return;
    submitLock.current = true;
    setSubmitting(true);
    let completed = false;
    try {
      ({ completed } = await postReplaceModelReferences(payload));
    } catch {
      // HTTP 校验错误和批量执行失败使用相同的结束反馈。
    } finally {
      toast({
        status: completed ? 'success' : 'error',
        title: completed ? t('config_model:replace_success') : t('config_model:replace_failed')
      });
      onSubmitted();
    }
  };

  const onReplace = () => {
    if (!sources || !body) return;
    const includesEmbedding =
      body.mode === 'invalid' ||
      body.replacements.some(
        ({ sourceModelId }) => modelsById.get(sourceModelId)?.type === ModelTypeEnum.embedding
      );
    if (includesEmbedding) {
      openConfirm({ onConfirm: () => submit(body) })();
    } else {
      void submit(body);
    }
  };

  const selectedAllModelIds = useMemo(
    () => allRows.flatMap(({ sourceModelId }) => (sourceModelId ? [sourceModelId] : [])),
    [allRows]
  );
  const selectedAllModelIdsKey = selectedAllModelIds.join(',');
  const selectedAllSources = new Set(selectedAllModelIds);
  const selectedAllTargets = getSelectedTargetIds(allRows);
  const readAllImpactSummary = useCallback(
    () => getModelImpactSummary({ modelIds: selectedAllModelIdsKey.split(',') }),
    [selectedAllModelIdsKey]
  );
  const allImpactQuery = useModelQuery({
    enabled: !!sources && activeTab === 'all' && !!selectedAllModelIdsKey,
    queryKey: `model-reference-all-summary:${selectedAllModelIdsKey}`,
    observeCatalog: false,
    read: readAllImpactSummary
  });
  const allImpactById = useMemo(
    () => new Map(allImpactQuery.data?.items.map((item) => [item.modelId, item])),
    [allImpactQuery.data?.items]
  );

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
    if (loading) return <MyBox isLoading minH="160px" />;
    if (error) {
      return (
        <Button variant="link" onClick={onRetry}>
          {t('config_model:replace_impact_retry')}
        </Button>
      );
    }
    if (!rows.length) {
      return <EmptyTip mt={0} pt={8} pb={6} textGap={4} iconSize="72px" text={emptyText} />;
    }

    // 固定行只有设置了目标才进入本批替换。被其他行选为目标的源行暂时不能参与替换。
    const selectedSources = new Set(
      rows.flatMap(({ sourceModelId, targetModelId }) =>
        sourceModelId && targetModelId ? [sourceModelId] : []
      )
    );
    const selectedTargets = new Set(getSelectedTargetIds(rows));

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
                  isDisabled={selectedTargets.has(sourceModelId)}
                  canBeUnset={Boolean(targetModelId)}
                  list={getTargetOptions({ models: sources.models, source, selectedSources })}
                  aria-label={targetPlaceholder}
                  placeholder={targetPlaceholder}
                  value={targetModelId}
                  onChange={(modelId) => onTargetChange(sourceModelId, modelId)}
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
                    onChange={(modelId) =>
                      setAllRows((current) =>
                        current.map((row) =>
                          row.id === id
                            ? { ...row, sourceModelId: modelId, targetModelId: undefined }
                            : row
                        )
                      )
                    }
                  />
                  {sourceModelId && allImpactQuery.loading && <Skeleton h={4} w="155px" mt={1} />}
                  {sourceModelId && allImpactQuery.loaded && (
                    <ImpactCounts
                      appCount={allImpactById.get(sourceModelId)?.appCount ?? 0}
                      datasetCount={allImpactById.get(sourceModelId)?.datasetCount ?? 0}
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
                        canBeUnset={Boolean(targetModelId)}
                        list={getTargetOptions({
                          models: sources.models,
                          source,
                          selectedSources: selectedAllSources
                        })}
                        aria-label={targetPlaceholder}
                        placeholder={targetPlaceholder}
                        value={targetModelId}
                        onChange={(modelId) =>
                          setAllRows((current) =>
                            current.map((row) =>
                              row.id === id ? { ...row, targetModelId: modelId } : row
                            )
                          )
                        }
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
                    onClick={() => setAllRows((current) => current.filter((row) => row.id !== id))}
                  />
                </Flex>
              </Grid>
            );
          })}
        </>
      )}
      {!!allImpactQuery.error && (
        <Button variant="link" size="sm" mt={2} onClick={allImpactQuery.refresh}>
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
        onClick={() => setAllRows((current) => [...current, { id: getNanoid() }])}
      >
        {t('config_model:replace_add')}
      </Button>
    </>
  );

  const invalidPanel = sources && (
    <>
      {invalidQuery.loading ? (
        <MyBox isLoading minH="160px" />
      ) : invalidQuery.error ? (
        <Button variant="link" onClick={invalidQuery.refresh}>
          {t('config_model:replace_impact_retry')}
        </Button>
      ) : !invalidQuery.data?.items.length ? (
        <EmptyTip
          mt={0}
          pt={8}
          pb={6}
          textGap={4}
          iconSize="72px"
          text={t('config_model:replace_no_invalid_models')}
        />
      ) : (
        <>
          <Box mb={2}>
            <ImpactCounts
              appCount={invalidQuery.data.appCount}
              datasetCount={invalidQuery.data.datasetCount}
            />
          </Box>
          <TableHeading
            left={t('config_model:replace_model_type')}
            right={t('config_model:replace_target')}
          />
          {invalidFields.map(({ key, type }) => (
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
                aria-label={`${t(getTypeLabel(type))} ${targetPlaceholder}`}
                placeholder={targetPlaceholder}
                value={invalidTargets[key]}
                onChange={(id) => setInvalidTargets((current) => ({ ...current, [key]: id }))}
              />
            </Grid>
          ))}
        </>
      )}
    </>
  );

  const showDisableCheckbox =
    sources && (activeTab === 'all' || (activeTab === 'upcoming' && upcomingRows.length > 0));

  return (
    <>
      <MyModal
        size="lg"
        isCentered
        borderRadius="10px"
        title={title}
        aria-label={title}
        isLoading={statusLoading || submitting}
        closeOnEsc={!submitting}
        closeOnOverlayClick={!submitting}
        showCloseButton={!submitting}
        onClose={submitting ? undefined : onClose}
        bodyStyles={{ pt: 2, minH: statusLoading ? '140px' : undefined }}
        footerStyles={{ align: 'center' }}
        footer={
          <>
            {showDisableCheckbox && (
              <Checkbox
                mr="auto"
                size="sm"
                isChecked={disableSourceModels}
                isDisabled={submitting}
                onChange={(e) => setDisableSourceModels(e.target.checked)}
              >
                {t('config_model:replace_disable_sources')}
              </Checkbox>
            )}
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
              isDisabled={!sources || !body}
              isLoading={submitting}
              onClick={onReplace}
            >
              {t('config_model:replace_action')}
            </Button>
          </>
        }
      >
        <Text color="myGray.500" mb={6}>
          {t('config_model:replace_intro')}
        </Text>
        {!!statusQuery.error && (
          <Button variant="link" onClick={statusQuery.refresh}>
            {t('config_model:replace_impact_retry')}
          </Button>
        )}
        {sources && (
          <Tabs
            colorScheme="primary"
            isFitted
            isLazy
            index={replaceTabs.findIndex(({ value }) => value === activeTab)}
            onChange={(index) => setSelectedTab(replaceTabs[index]?.value ?? 'all')}
          >
            <TabList borderBottomWidth="1px" borderColor="myGray.250" mb={2}>
              {replaceTabs.map(({ value, label }) => {
                const hasDot = value !== 'all' && !!badges?.[value];
                return (
                  <Tab
                    key={value}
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
            <TabPanels>
              <TabPanel p={0}>{allPanel}</TabPanel>
              <TabPanel p={0}>{invalidPanel}</TabPanel>
              <TabPanel p={0}>
                {renderFixedRowsPanel({
                  rows: disabledRows,
                  impactById: invalidImpactById,
                  loading: invalidQuery.loading,
                  error: invalidQuery.error,
                  onRetry: invalidQuery.refresh,
                  emptyText: t('config_model:replace_no_disabled_models'),
                  tag: 'disabled',
                  onTargetChange: (sourceModelId, targetModelId) =>
                    setDisabledTargets((current) => ({
                      ...current,
                      [sourceModelId]: targetModelId
                    }))
                })}
              </TabPanel>
              <TabPanel p={0}>
                {renderFixedRowsPanel({
                  rows: upcomingRows,
                  impactById: upcomingImpactById,
                  loading: !!upcomingIdsKey && upcomingQuery.loading,
                  error: upcomingQuery.error,
                  onRetry: upcomingQuery.refresh,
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
        )}
      </MyModal>
      <ConfirmModal isLoading={submitting} />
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
  onChange
}: {
  sources: ModelReferenceSourcesResponse;
  excludeModelIds: string[];
  value?: string;
  placeholder: string;
  ariaLabel: string;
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
                      <Box noOfLines={1} minW={0} overflow="hidden">
                        {model.name}
                      </Box>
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
              <Box noOfLines={1} minW={0} overflow="hidden">
                {selectedModel.name}
              </Box>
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
        if (!modelId || modelId === value) return;
        onChange(String(modelId));
      }}
      ButtonProps={{
        size: 'md',
        h: '40px',
        fontWeight: 'normal',
        color: selectedModel ? 'myGray.900' : 'myGray.500',
        whiteSpace: 'nowrap',
        'aria-label': ariaLabel
      }}
    />
  );
};
