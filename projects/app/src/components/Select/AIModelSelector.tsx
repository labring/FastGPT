import React, { useEffect, useMemo, useRef, useState } from 'react';
import DeprecationTag from '@/components/core/ai/DeprecationTag';
import MultimodalTag from '@/components/core/ai/MultimodelTag';
import TestModeBetaTag from '@/components/core/ai/TestModeBetaTag';
import { useModelList } from '@/web/core/ai/model/useModelList';
import { useModelSummary } from '@/web/core/ai/model/useModelSummary';
import { useUserModelStore } from '@/web/core/ai/model/useUserModelStore';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { Box, Flex, type ResponsiveValue } from '@chakra-ui/react';
import { HUGGING_FACE_ICON } from '@fastgpt/global/common/system/constants';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { MyModelItemType } from '@fastgpt/global/openapi/core/ai/model/api';
import type { OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyTag from '@fastgpt/web/components/common/Tag';
import type { SelectProps } from '@fastgpt/web/components/common/MySelect';
import MultipleRowSelect from '@fastgpt/web/components/common/MySelect/MultipleRowSelect';
import type { ListItemType } from '@fastgpt/web/components/common/MySelect/type';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import {
  isModelAllowedByValues,
  resolveModelSelectorDisabled,
  resolveModelSelectorProviders,
  resolveModelSelectorSelection,
  shouldShowTestModeTag,
  sortModelSelectorModels
} from './AIModelSelector.utils';
import { ModelStatusLabel } from './ModelStatusLabel';

type Props = Omit<SelectProps, 'list'> & {
  modelType: ModelTypeEnum;
  /** 迁移期限制模型范围；候选模型仍来自当前成员完整目录。 */
  list?: SelectProps['list'];
  disableTip?: string;
  noOfLines?: ResponsiveValue<number>;
  canBeUnset?: boolean;
  unsetLabel?: string;
  outLinkAuthData?: OutLinkChatAuthProps;
  /** 只展示具备视觉/音频/视频能力的候选，不要求父组件预加载模型列表。 */
  vision?: boolean;
  audio?: boolean;
  video?: boolean;
  excludeHidden?: boolean;
  appId?: string;
  requireTtsVoice?: boolean;
  filterModel?: (model: MyModelItemType) => boolean;
  singleColumn?: boolean;
};

const UNSET_MODEL_VALUE = '';
const modelAvatarSizeMap = { sm: '1rem', md: '1.2rem', lg: '1.4rem' } as const;
const getModelAvatarSize = (size?: Props['size']) =>
  typeof size === 'string' && size in modelAvatarSizeMap
    ? modelAvatarSizeMap[size as keyof typeof modelAvatarSizeMap]
    : modelAvatarSizeMap.md;

const ModelLabel = ({
  model,
  avatarSize,
  noOfLines,
  showTags = true
}: {
  model: MyModelItemType;
  avatarSize: string;
  noOfLines?: ResponsiveValue<number>;
  showTags?: boolean;
}) => {
  const { t } = useTranslation();
  const enableTeamModel = useSystemStore((state) => state.feConfigs.enable_team_model);
  const multimodalEmbedding = model.type === ModelTypeEnum.embedding && !!model.config.vision;
  const isSystem = model.scope === ModelScopeEnum.system;
  return (
    <Flex
      data-preserve-width
      alignItems={'center'}
      justifyContent={'space-between'}
      py={1}
      w={'100%'}
      minW={0}
    >
      <Flex alignItems={'center'} flex={'1 1 0'} minW={0}>
        <Avatar
          borderRadius={'0'}
          mr={2}
          src={model.avatar || HUGGING_FACE_ICON}
          fallbackSrc={HUGGING_FACE_ICON}
          w={avatarSize}
        />
        <MyTooltip label={model.name} showOnlyWhenOverflow shouldWrapChildren={false}>
          <Box
            data-preserve-width
            w={'100%'}
            noOfLines={noOfLines ?? 1}
            minW={0}
            overflow={'hidden'}
          >
            {model.name}
          </Box>
        </MyTooltip>
      </Flex>
      {showTags && (
        <Flex alignItems={'center'} gap={1} ml={2} flexShrink={0}>
          {isSystem && model.isUpcomingDeprecation === true && (
            <DeprecationTag size="sm" plannedDeprecationAt={model.plannedDeprecationAt} />
          )}
          {isSystem && enableTeamModel && (
            <MyTag type={'borderFill'} colorSchema={'gray'} fontSize={'xs'} px={1.5} py={0.5}>
              {t('common:model.system_model_tag')}
            </MyTag>
          )}
          {shouldShowTestModeTag(model) && <TestModeBetaTag />}
          {multimodalEmbedding && <MultimodalTag />}
        </Flex>
      )}
    </Flex>
  );
};

/** 收起时仅查询当前模型详情；展开时校验候选目录，显示和选择都不使用隐式默认值。 */
const AIModelSelector = ({
  modelType,
  list: restrictedList,
  onChange,
  disableTip,
  noOfLines,
  canBeUnset = false,
  unsetLabel,
  placeholder,
  outLinkAuthData,
  vision,
  audio,
  video,
  excludeHidden,
  appId,
  // Chakra Button 不消费 isInvalid，留在兜底 props 里只会泄漏成 DOM 非法属性。
  isInvalid: _isInvalid,
  requireTtsVoice,
  filterModel,
  singleColumn,
  ...props
}: Props) => {
  const { t, i18n } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);

  const {
    modelList,
    loading,
    error: catalogError
  } = useModelList({
    outLinkAuthData,
    enabled: isOpen,
    modelType,
    vision,
    audio,
    video,
    excludeHidden
  });
  const getModelProvider = useUserModelStore((state) => state.getModelProvider);
  const getModelProviders = useUserModelStore((state) => state.getModelProviders);
  const catalogVersion = useUserModelStore((state) => state.version);
  const avatarSize = useMemo(() => getModelAvatarSize(props.size), [props.size]);
  const allowedValues = useMemo(
    () =>
      restrictedList === undefined
        ? undefined
        : new Set(restrictedList.map((item) => String(item.value))),
    [restrictedList]
  );
  const currentValue = isEmptyModelValue(props.value) ? '' : String(props.value);
  const detailState = useModelSummary({
    modelId: currentValue,
    appId,
    outLinkAuthData
  });
  // 模型仍启用但管理员中途关闭所需能力开关（视觉/音频/视频）时，槽位显式标红为「能力未开启」，
  // 不复用「已停用」以免与模型真实启停状态冲突，并与左侧置灰上传入口和后端硬拒绝保持一致。
  const lacksCapability = useMemo(() => {
    const detail = detailState.detail;
    if (!detail || detail.status !== 'active') return false;
    return Boolean(
      (vision && detail.vision === false) ||
      (audio && detail.audio === false) ||
      (video && detail.video === false)
    );
  }, [audio, detailState.detail, video, vision]);

  const models = useMemo(
    () =>
      sortModelSelectorModels(
        modelList.filter(
          (model) =>
            model.type === modelType &&
            (!filterModel || filterModel(model)) &&
            (!requireTtsVoice ||
              (model.type === ModelTypeEnum.tts &&
                model.config.voices.some(({ value }) => value.trim().length > 0))) &&
            (allowedValues === undefined || isModelAllowedByValues(model, allowedValues))
        )
      ),
    [allowedValues, filterModel, modelList, modelType, requireTtsVoice]
  );
  const selection = useMemo(
    () =>
      resolveModelSelectorSelection({
        models,
        value: currentValue
      }),
    [currentValue, models]
  );
  const selectedModel = selection?.model;
  const { setFromCatalog } = detailState;
  const normalizedSelectionRef = useRef<string>();
  const checkedCatalogRef = useRef<string>();

  // 目录已确认当前模型时直接复用；目录缺少当前 ID 时保留收起态已有展示信息。
  useEffect(() => {
    if (!isOpen || loading || catalogError) {
      checkedCatalogRef.current = undefined;
      return;
    }
    if (!currentValue) return;
    const key = JSON.stringify([catalogVersion, currentValue, appId]);
    if (checkedCatalogRef.current === key) return;
    checkedCatalogRef.current = key;
    const currentModel = modelList.find((model) => model.modelId === currentValue);
    if (currentModel) setFromCatalog(currentModel);
  }, [
    appId,
    catalogError,
    catalogVersion,
    currentValue,
    setFromCatalog,
    isOpen,
    loading,
    modelList
  ]);

  // 完整目录加载后自动把旧 model 值写回 modelId，选择器对外只输出稳定 ID。
  useEffect(() => {
    if (!isOpen || loading || catalogError || !selection?.shouldNormalize) {
      normalizedSelectionRef.current = undefined;
      return;
    }

    const normalizationKey = `${currentValue}:${selection.normalizedValue}`;
    if (normalizedSelectionRef.current === normalizationKey) return;
    normalizedSelectionRef.current = normalizationKey;
    setFromCatalog(selection.model);
    onChange?.(selection.normalizedValue);
  }, [catalogError, currentValue, setFromCatalog, isOpen, loading, onChange, selection]);

  const providerIds = resolveModelSelectorProviders({
    models,
    providers: getModelProviders(i18n.language)
  });
  const grouped = !singleColumn && models.length > 10;
  const selectorList: ListItemType[] = grouped
    ? providerIds.map((providerId) => {
        const provider = getModelProvider(providerId, i18n.language);
        return {
          value: providerId,
          label: (
            <Flex alignItems={'center'} py={1}>
              <Avatar src={provider.avatar || HUGGING_FACE_ICON} w={'1rem'} mr={2} />
              <Box>{provider.name}</Box>
            </Flex>
          ),
          children: models
            .filter((model) => model.provider === providerId)
            .map((model) => ({
              value: model.modelId,
              label: <ModelLabel model={model} avatarSize={avatarSize} />
            }))
        };
      })
    : models.map((model) => ({
        value: model.modelId,
        label: <ModelLabel model={model} avatarSize={avatarSize} noOfLines={noOfLines} />
      }));
  if (canBeUnset)
    selectorList.unshift({
      value: UNSET_MODEL_VALUE,
      label: <Flex>{unsetLabel ?? t('common:not_model_config')}</Flex>,
      children: []
    });

  const selector = (
    <MultipleRowSelect
      label={
        <ModelStatusLabel
          modelId={currentValue}
          detail={detailState.detail}
          loading={detailState.loading}
          error={detailState.error}
          emptyLabel={canBeUnset ? unsetLabel : placeholder}
          avatarSize={avatarSize}
          showUpcomingDeprecationTag
          hideUpcomingDeprecationTagWhenDisabled
          disabledLabel={(name) => t('common:model_disabled_prefix', { model: name })}
          unavailableLabel={
            lacksCapability
              ? (name) => t('common:model_capability_disabled_prefix', { model: name })
              : undefined
          }
        />
      }
      list={loading || catalogError ? [] : selectorList}
      isLoading={isOpen && loading}
      emptyTip={
        loading
          ? t('common:model_loading_label')
          : catalogError
            ? t('common:model_detail_load_failed')
            : undefined
      }
      onOpenFunc={() => {
        setIsOpen(true);
      }}
      onCloseFunc={() => setIsOpen(false)}
      value={
        selectedModel
          ? grouped
            ? [selectedModel.provider, selectedModel.modelId]
            : [selectedModel.modelId]
          : canBeUnset && currentValue === UNSET_MODEL_VALUE
            ? [UNSET_MODEL_VALUE]
            : []
      }
      placeholder={placeholder ?? t('common:not_model_config')}
      rowMinWidth="160px"
      onSelect={(values) => {
        if (canBeUnset && values[0] === UNSET_MODEL_VALUE) {
          onChange?.(UNSET_MODEL_VALUE);
          return;
        }

        // 分组模式下点击左侧列只是切换提供商，第二列仍是上一次的模型：
        // 此时回调会把「没变的模型」当成新选择，进而触发一次无意义的保存。
        // 只有真正选中具体模型（叶子节点）才算变更。
        const value = grouped ? values[1] : values[0];
        if (value === undefined) return;
        // 选择器默认会展开已选模型所在的提供商，重选同一个模型不应产生 update 请求
        if (value === currentValue) return;

        const model = models.find((item) => item.modelId === value);
        if (model) setFromCatalog(model);
        onChange?.(value);
      }}
      ButtonProps={{
        size: 'md',
        ...props,
        isDisabled: resolveModelSelectorDisabled({
          isDisabled: props.isDisabled,
          disableTip
        }),
        whiteSpace: 'nowrap'
      }}
    />
  );

  if (!disableTip) return selector;

  return (
    <MyTooltip label={disableTip} shouldWrapChildren={false}>
      <Box w={props.w ?? props.width ?? '100%'} maxW={props.maxW ?? props.maxWidth}>
        {selector}
      </Box>
    </MyTooltip>
  );
};

export default AIModelSelector;
