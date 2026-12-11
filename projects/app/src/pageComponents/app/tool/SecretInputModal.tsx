import { Box, Button, Flex, HStack, Input, Tag, VStack, useDisclosure } from '@chakra-ui/react';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { isUnconfiguredSystemToolInputConfig } from '@fastgpt/global/core/app/tool/systemTool/utils';
import { isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import { SystemToolInputConfigParamSchema } from '@fastgpt/global/core/plugin/secret/type';
import type { PluginToolSecretListItemType } from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useTranslation } from 'next-i18next';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMemoizedFn } from 'ahooks';
import MyIcon from '@fastgpt/web/components/common/Icon';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import type {
  FlowNodeInputItemType,
  InputConfigType,
  ReferenceValueType
} from '@fastgpt/global/core/workflow/type/io';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { useForm, Controller, useWatch } from 'react-hook-form';
import { type SecretValueType } from '@fastgpt/global/common/secret/type';
import {
  formatSecretReference,
  getSecretReferenceValue,
  getSecretPlainValue,
  getSecretCipherValue
} from '@fastgpt/global/common/secret/utils';
import { normalizeToolInputValue } from '@fastgpt/global/core/app/tool/systemTool/codec';
import IconButton from '@/pageComponents/account/team/OrgManage/IconButton';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import InputRender from '@/components/core/app/formRender';
import { secretInputTypeToInputType } from '@/components/core/app/formRender/utils';
import { getAppToolTemplates } from '@/web/core/app/api/tool';
import { getPluginToolSecretList } from '@/web/core/plugin/team/api';
import type { NodeTemplateListItemType } from '@fastgpt/global/core/workflow/type/node';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { InputTypeEnum } from '@/components/core/app/formRender/constant';
import UseGuideModal from '@/components/common/Modal/UseGuideModal';
import SecretValueInput from '@/components/common/secret/SecretValueInput';
import NodeInputSelect from '@fastgpt/web/components/core/workflow/NodeInputSelect';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import ManagedToolSecretsList from './ToolSecret/ManagedToolSecretsList';
import { SecretRadioDot } from './ToolSecret/ToolSecretCard';
import { notifyTeamSecretMutated } from './ToolSecret/useInvalidTeamSecretsMap';

export type ToolParamsFormType = {
  type: SystemToolSecretInputTypeEnum;
  secretId?: string;
  value?: Record<string, SecretInputValue>;
};

type SecretInputFormValues = Omit<ToolParamsFormType, 'type'> & {
  type?: SystemToolSecretInputTypeEnum;
};

type SecretInputFormProps = {
  referenceList?: SecretReferenceList;
  renderReference?: (params: {
    list: SecretReferenceList;
    value?: ReferenceValueType;
    onSelect: (value?: ReferenceValueType) => void;
  }) => React.ReactElement;
  appId?: string;
  parentId?: string;
  source?: string;
  version?: string;
  isFolder?: boolean;
  inputConfig: FlowNodeInputItemType;
  hasSystemSecret?: boolean;
  secretCost?: number;
  courseUrl?: string;
  readmeUrl?: string;
  formId?: string;
  showTitle?: boolean;
  onChange?: (data: ToolParamsFormType) => void;
  onTypeChange?: (type: SystemToolSecretInputTypeEnum) => void;
  onTeamSecretValidityChange?: (valid: boolean) => void;
  showExpandControl?: boolean;
  isExpanded?: boolean;
  onToggleExpand?: (isExpanded: boolean) => void;
  onSubmit?: (data: ToolParamsFormType) => void;
};

type SecretInputValue = SecretValueType | { value: number | boolean };
type FieldMode = 'manual' | 'reference';

const secretInputModeTypeMap = {
  input: FlowNodeInputTypeEnum.input,
  numberInput: FlowNodeInputTypeEnum.numberInput,
  secret: FlowNodeInputTypeEnum.password,
  switch: FlowNodeInputTypeEnum.switch,
  select: FlowNodeInputTypeEnum.select
} satisfies Record<InputConfigType['inputType'], FlowNodeInputTypeEnum>;

export type SecretReferenceList = {
  label: string | React.ReactNode;
  value: string;
  name?: string;
  avatar?: string;
  children: {
    label: string;
    value: string;
    valueType?: WorkflowIOValueTypeEnum;
  }[];
}[];

/** 编辑器兼容旧数字和开关配置。 */
export const normalizeInputValue = (
  value: unknown,
  inputType: InputConfigType['inputType'] = 'secret'
): SecretInputValue => {
  return normalizeToolInputValue({ value, inputType }) ?? { value: '' };
};

/** 运行时窄化并解析表单所需的 system_input_config 值，替代未校验类型断言。 */
export const parseToolParamsFormValue = (
  value: unknown,
  inputList?: InputConfigType[]
): ToolParamsFormType | undefined => {
  if (isUnconfiguredSystemToolInputConfig(value)) {
    return undefined;
  }
  const parsed = SystemToolInputConfigParamSchema.safeParse(value);
  if (!parsed.success || parsed.data.type === undefined) {
    return undefined;
  }

  const inputTypeMap = new Map(inputList?.map((item) => [item.key, item.inputType]) ?? []);
  const parsedValue = parsed.data.value
    ? Object.fromEntries(
        Object.entries(parsed.data.value).flatMap(([key, fieldVal]) => {
          const normalized = normalizeToolInputValue({
            value: fieldVal,
            inputType: inputTypeMap.get(key) ?? 'input'
          });
          return normalized ? [[key, normalized]] : [];
        })
      )
    : undefined;

  return {
    type: parsed.data.type,
    ...(parsed.data.secretId !== undefined ? { secretId: parsed.data.secretId } : {}),
    ...(parsedValue !== undefined ? { value: parsedValue } : {})
  };
};

export const filterReferenceListByInputType = (
  referenceList: SecretReferenceList,
  inputType: InputConfigType['inputType']
) => {
  const valueType =
    inputType === 'numberInput'
      ? WorkflowIOValueTypeEnum.number
      : inputType === 'switch'
        ? WorkflowIOValueTypeEnum.boolean
        : WorkflowIOValueTypeEnum.string;

  return referenceList
    .map((source) => ({
      ...source,
      children: source.children.filter(
        (child) =>
          child.valueType === undefined ||
          child.valueType === WorkflowIOValueTypeEnum.any ||
          child.valueType === valueType
      )
    }))
    .filter((source) => source.children.length > 0);
};

export const SecretInputForm = ({
  referenceList = [],
  renderReference,
  appId,
  parentId,
  source,
  version,
  hasSystemSecret,
  secretCost = 0,
  isFolder,
  inputConfig,
  courseUrl,
  readmeUrl,
  formId,
  showTitle = true,
  onChange,
  onTypeChange,
  onTeamSecretValidityChange,
  showExpandControl = false,
  isExpanded = true,
  onToggleExpand,
  onSubmit
}: SecretInputFormProps) => {
  const { t, i18n } = useTranslation();
  const { feConfigs } = useSystemStore();
  const isPlus = Boolean(feConfigs?.isPlus);
  const effectiveHasSystemSecret = !isTeamPluginSource(source) && Boolean(hasSystemSecret);
  const { isOpen: isSystemCostOpen, onToggle: onToggleSystemCost } = useDisclosure({
    defaultIsOpen: false
  });
  const inputList = useMemo(() => inputConfig.inputList || [], [inputConfig.inputList]);
  const [fieldModes, setFieldModes] = useState<Record<string, FieldMode>>({});
  const toolScopeKey = `${parentId ?? ''}|${source ?? ''}|${version ?? ''}|${appId ?? ''}`;
  const [createdSecretsState, setCreatedSecretsState] = useState<{
    scopeKey: string;
    items: PluginToolSecretListItemType[];
  }>({ scopeKey: toolScopeKey, items: [] });

  const isExplicitlyUnconfigured = isUnconfiguredSystemToolInputConfig(inputConfig.value);
  const initialValue = parseToolParamsFormValue(inputConfig.value, inputList);
  const isInitiallyInvalidSystemSecret =
    initialValue?.type === SystemToolSecretInputTypeEnum.system && !effectiveHasSystemSecret;
  // 内联编辑模式遇到显式未激活态（如复制/导入清除绑定后）时，保留未选中状态直到用户主动点选凭据，
  // 避免仅编辑普通参数并保存时静默回写系统密钥或托管密钥。
  const preserveUnconfiguredInline = isExplicitlyUnconfigured && !onSubmit;
  const preserveUnconfiguredInlineRef = useRef(preserveUnconfiguredInline);
  const wasInitiallyConfiguredRef = useRef(
    Boolean(initialValue) && !isInitiallyInvalidSystemSecret
  );
  const initialSelectedSecretIdRef = useRef(
    initialValue?.type === SystemToolSecretInputTypeEnum.team ? initialValue.secretId : undefined
  );
  const userTouchedSelectionRef = useRef(false);
  const [userTouchedSelection, setUserTouchedSelection] = useState(false);

  /** 按类型收敛提交载荷：system 不带凭证与 secretId，team 只带 secretId，manual 只带 value。 */
  const normalizeFormValue = useCallback((data: ToolParamsFormType): ToolParamsFormType => {
    if (data.type === SystemToolSecretInputTypeEnum.system) {
      return { type: SystemToolSecretInputTypeEnum.system };
    }
    if (data.type === SystemToolSecretInputTypeEnum.team) {
      return {
        type: SystemToolSecretInputTypeEnum.team,
        secretId: data.secretId
      };
    }
    return data.value
      ? {
          type: SystemToolSecretInputTypeEnum.manual,
          value: Object.fromEntries(
            Object.entries(data.value).filter(([, value]) => value !== null)
          )
        }
      : { type: SystemToolSecretInputTypeEnum.manual };
  }, []);

  const form = useForm<SecretInputFormValues>({
    defaultValues: (() => {
      const defaultValue = isInitiallyInvalidSystemSecret ? undefined : initialValue;
      const defaultFields = defaultValue?.value;
      if (defaultValue) {
        return normalizeFormValue({
          ...defaultValue,
          ...(defaultValue.type === SystemToolSecretInputTypeEnum.manual
            ? {
                value: inputList.reduce<Record<string, SecretInputValue>>((acc, item) => {
                  acc[item.key] = normalizeInputValue(defaultFields?.[item.key], item.inputType);
                  return acc;
                }, {})
              }
            : {})
        });
      }
      const emptyManualValues =
        inputList?.reduce<Record<string, SecretInputValue>>((acc, item) => {
          acc[item.key] = { value: '' };
          return acc;
        }, {}) || {};
      if (preserveUnconfiguredInline) {
        return {
          value: emptyManualValues
        };
      }
      return normalizeFormValue({
        type: effectiveHasSystemSecret
          ? SystemToolSecretInputTypeEnum.system
          : SystemToolSecretInputTypeEnum.manual,
        value: emptyManualValues
      });
    })()
  });
  const { unregister, setValue, getValues, handleSubmit, control, register } = form;
  const configType = useWatch({ control, name: 'type' });
  const selectedSecretId = useWatch({ control, name: 'secretId' });
  const formValues = useWatch({ control });

  const {
    data: secretListData,
    loading: loadingSecrets,
    run: refreshSecrets
  } = useRequest(
    async () => {
      if (!parentId) return null;
      return getPluginToolSecretList({
        pluginId: parentId,
        source,
        version,
        appId: appId || undefined,
        selectedSecretId: initialSelectedSecretIdRef.current
      });
    },
    {
      manual: false,
      refreshDeps: [parentId, source, version, appId],
      onSuccess(data) {
        setCreatedSecretsState({ scopeKey: toolScopeKey, items: [] });
        // 首次未配置状态按产品优先级自动选中：我的密钥 > 团队密钥（商业版）> 系统密钥 > 临时密钥
        if (
          !data ||
          wasInitiallyConfiguredRef.current ||
          userTouchedSelectionRef.current ||
          preserveUnconfiguredInlineRef.current
        ) {
          return;
        }
        const firstAvailableMine = data.mySecrets.find((item) => item.available);
        if (firstAvailableMine) {
          setValue('type', SystemToolSecretInputTypeEnum.team);
          setValue('secretId', firstAvailableMine.id);
          setValue('value', undefined);
          onTypeChange?.(SystemToolSecretInputTypeEnum.team);
          return;
        }
        const firstAvailableTeam = isPlus
          ? data.teamSecrets.find((item) => item.available)
          : undefined;
        if (firstAvailableTeam) {
          setValue('type', SystemToolSecretInputTypeEnum.team);
          setValue('secretId', firstAvailableTeam.id);
          setValue('value', undefined);
          onTypeChange?.(SystemToolSecretInputTypeEnum.team);
        }
      }
    }
  );

  const mySecrets = useMemo(() => {
    const serverSecrets = secretListData?.mySecrets ?? [];
    const scopedCreatedSecrets =
      createdSecretsState.scopeKey === toolScopeKey ? createdSecretsState.items : [];
    if (scopedCreatedSecrets.length === 0) return serverSecrets;
    const serverIds = new Set(serverSecrets.map((item) => item.id));
    return [...scopedCreatedSecrets.filter((item) => !serverIds.has(item.id)), ...serverSecrets];
  }, [createdSecretsState, toolScopeKey, secretListData?.mySecrets]);
  const teamSecrets = useMemo(
    () => (isPlus ? (secretListData?.teamSecrets ?? []) : []),
    [isPlus, secretListData?.teamSecrets]
  );
  const selectedSecretStatus = secretListData?.selectedSecretStatus;

  const isSelectedInLists = useMemo(() => {
    if (!selectedSecretStatus) return false;
    return (
      mySecrets.some((item) => item.id === selectedSecretStatus.id) ||
      teamSecrets.some((item) => item.id === selectedSecretStatus.id)
    );
  }, [mySecrets, teamSecrets, selectedSecretStatus]);

  const showOtherOwnerSecretCard =
    !!selectedSecretStatus &&
    !isSelectedInLists &&
    selectedSecretStatus.exists &&
    selectedSecretStatus.available;

  const showInvalidSelectedBanner =
    (isInitiallyInvalidSystemSecret && !userTouchedSelection) ||
    (!!selectedSecretStatus && (!selectedSecretStatus.exists || !selectedSecretStatus.available));

  const isTeamSecretSelectable = useCallback(
    (id?: string) => {
      const trimmed = id?.trim();
      if (!trimmed) return false;
      if (!secretListData) return true;
      const inMine = mySecrets.find((item) => item.id === trimmed);
      if (inMine) return inMine.available;
      const inTeam = teamSecrets.find((item) => item.id === trimmed);
      if (inTeam) return inTeam.available;
      if (selectedSecretStatus?.id === trimmed) {
        return selectedSecretStatus.exists && selectedSecretStatus.available;
      }
      return false;
    },
    [mySecrets, teamSecrets, secretListData, selectedSecretStatus]
  );

  const { data: childTools = [] } = useRequest<NodeTemplateListItemType[], []>(
    async () => {
      if (!isFolder) return [];
      return getAppToolTemplates({ parentId, source });
    },
    {
      manual: false,
      refreshDeps: [isFolder, parentId, source]
    }
  );

  const changeConfigType = (type: SystemToolSecretInputTypeEnum, nextSecretId?: string) => {
    userTouchedSelectionRef.current = true;
    setUserTouchedSelection(true);
    setValue('type', type);
    if (type === SystemToolSecretInputTypeEnum.team) {
      setValue('secretId', nextSecretId);
      setValue('value', undefined);
    } else if (type === SystemToolSecretInputTypeEnum.system) {
      setValue('secretId', undefined);
      setValue('value', undefined);
    } else {
      setValue('secretId', undefined);
    }
    onTypeChange?.(type);
  };

  const getFieldMode = (key: string, value?: SecretInputValue): FieldMode =>
    fieldModes[key] || (getSecretReferenceValue(value) ? 'reference' : 'manual');

  const changeFieldMode = (key: string, mode: FieldMode) => {
    setFieldModes((prev) => ({ ...prev, [key]: mode }));
    const fieldPath = `value.${key}` as any;
    const fieldValuePath = `value.${key}.value` as any;
    // 手动密钥现在注册整个 wrapper，切换模式时一并清除旧控件的校验规则。
    unregister(fieldPath);
    // null 阻止引用控件回退到旧默认值，同时保留必填校验。
    setValue(fieldPath, null);

    if (mode === 'manual') {
      setValue(fieldValuePath, '');
    }
  };

  const isCardExpanded = (type: SystemToolSecretInputTypeEnum) =>
    configType === type && isExpanded;

  const expandCard = (type: SystemToolSecretInputTypeEnum) => {
    if (configType !== type) {
      changeConfigType(type);
    }
    onToggleExpand?.(true);
  };

  const renderExpandButton = (type: SystemToolSecretInputTypeEnum) => {
    if (!showExpandControl || isCardExpanded(type)) return null;

    return (
      <Button
        type={'button'}
        flexShrink={0}
        size={'xs'}
        h={'24px'}
        variant={'transparentBase'}
        color={'myGray.600'}
        leftIcon={<MyIcon name={'core/chat/chevronDown'} w={'12px'} color={'myGray.600'} />}
        px={2}
        onClick={() => expandCard(type)}
      >
        {t('workflow:Unfold')}
      </Button>
    );
  };

  const renderCollapseButton = () => {
    if (!showExpandControl) return null;

    return (
      <Button
        type={'button'}
        flexShrink={0}
        size={'xs'}
        h={'24px'}
        variant={'transparentBase'}
        color={'myGray.600'}
        leftIcon={<MyIcon name={'core/chat/chevronUp'} w={'12px'} color={'myGray.600'} />}
        px={2}
        onClick={() => onToggleExpand?.(false)}
      >
        {t('workflow:Fold')}
      </Button>
    );
  };

  const systemCostContent = (
    <Box w={'full'}>
      <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
        {isFolder ? (
          <HStack flex={1} minW={0}>
            <MyIcon name={'common/info'} w={'1.1rem'} color={'primary.600'} />
            <Box fontSize={'sm'}>{t('app:tool_active_system_config_price_desc_folder')}</Box>
          </HStack>
        ) : (
          <HStack flex={1} minW={0}>
            <MyIcon name={'common/info'} w={'1.1rem'} color={'primary.600'} />
            <Box fontSize={'sm'}>
              {t('app:tool_active_system_config_price_desc', {
                price: secretCost
              })}
            </Box>
          </HStack>
        )}
        {isFolder && (
          <IconButton
            name={isSystemCostOpen ? 'core/chat/chevronUp' : 'core/chat/chevronDown'}
            w={'16px'}
            color={'myGray.500'}
            aria-label={isSystemCostOpen ? t('workflow:Fold') : t('workflow:Unfold')}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSystemCost();
            }}
          />
        )}
      </Flex>
      {isFolder && isSystemCostOpen && (
        <Box fontSize={'sm'} pl={6} mt={2}>
          {childTools.map((tool) => (
            <Box key={tool.id} fontSize={'sm'} mb={1}>
              {t(selectPluginText(tool.name, i18n.language))}:{' '}
              {t('app:plugin_cost_per_times', { cost: tool.systemKeyCost || 0 })}
            </Box>
          ))}
        </Box>
      )}
    </Box>
  );

  const emitOnChange = useMemoizedFn((data: ToolParamsFormType) => {
    onChange?.(data);
  });
  const emitTeamSecretValidityChange = useMemoizedFn((valid: boolean) => {
    onTeamSecretValidityChange?.(valid);
  });

  useEffect(() => {
    if (preserveUnconfiguredInlineRef.current && !userTouchedSelectionRef.current) {
      return;
    }
    const parsed = parseToolParamsFormValue(formValues, inputList);
    if (parsed) {
      emitOnChange(normalizeFormValue(parsed));
    }
  }, [formValues, inputList, normalizeFormValue, emitOnChange]);

  useEffect(() => {
    register('secretId', {
      validate: (val) =>
        configType !== SystemToolSecretInputTypeEnum.team || isTeamSecretSelectable(val)
    });
  }, [register, configType, isTeamSecretSelectable]);

  useEffect(() => {
    emitTeamSecretValidityChange(
      configType !== SystemToolSecretInputTypeEnum.team || isTeamSecretSelectable(selectedSecretId)
    );
  }, [configType, selectedSecretId, isTeamSecretSelectable, emitTeamSecretValidityChange]);

  const otherOwnerLabel = selectedSecretStatus
    ? t('app:tool_secret_selected_other_owner', {
        owner: selectedSecretStatus.owner?.name || '',
        name: selectedSecretStatus.name || ''
      })
    : '';

  return (
    <Box
      as={onSubmit ? 'form' : 'div'}
      id={formId}
      onSubmit={
        onSubmit
          ? handleSubmit((data) => {
              if (!data.type) return;
              const normalized = normalizeFormValue({
                ...data,
                type: data.type
              });
              if (normalized.type === SystemToolSecretInputTypeEnum.team && normalized.secretId) {
                notifyTeamSecretMutated(normalized.secretId);
              }
              onSubmit(normalized);
            })
          : undefined
      }
    >
      <>
        {showTitle && (
          <FormLabel mb={2} fontSize={'md'}>
            {t('common:secret_key')}
          </FormLabel>
        )}
        <VStack align={'stretch'} spacing={3.5}>
          {/* 失效/不兼容原绑定密钥提示 */}
          {showInvalidSelectedBanner && (
            <Flex
              alignItems={'center'}
              gap={2}
              px={3}
              py={2}
              borderRadius={'md'}
              bg={'amber.50'}
              border={'1px solid'}
              borderColor={'amber.200'}
              color={'amber.700'}
              fontSize={'xs'}
            >
              <MyIcon name={'common/warn'} w={'14px'} flexShrink={0} />
              <Box>{t('app:tool_secret_selected_invalid')}</Box>
            </Flex>
          )}

          {/* 协作者查看他人私有密钥的脱敏已配置态 */}
          {showOtherOwnerSecretCard && selectedSecretStatus && (
            <Flex
              as={'button'}
              type={'button'}
              w={'full'}
              textAlign={'left'}
              alignItems={'center'}
              justifyContent={'space-between'}
              px={3}
              py={2.5}
              borderRadius={'md'}
              border={'1px solid'}
              borderColor={
                configType === SystemToolSecretInputTypeEnum.team &&
                selectedSecretId === selectedSecretStatus.id
                  ? 'primary.600'
                  : 'myGray.200'
              }
              bg={
                configType === SystemToolSecretInputTypeEnum.team &&
                selectedSecretId === selectedSecretStatus.id
                  ? 'primary.50'
                  : 'white'
              }
              cursor={'pointer'}
              aria-pressed={
                configType === SystemToolSecretInputTypeEnum.team &&
                selectedSecretId === selectedSecretStatus.id
              }
              onClick={() =>
                changeConfigType(SystemToolSecretInputTypeEnum.team, selectedSecretStatus.id)
              }
              gap={2}
            >
              <HStack spacing={2.5} minW={0} flex={1}>
                <SecretRadioDot
                  isChecked={
                    configType === SystemToolSecretInputTypeEnum.team &&
                    selectedSecretId === selectedSecretStatus.id
                  }
                />
                <MyTooltip label={otherOwnerLabel} showOnlyWhenOverflow>
                  <Box
                    fontSize={'sm'}
                    fontWeight={'500'}
                    color={'myGray.900'}
                    overflow={'hidden'}
                    textOverflow={'ellipsis'}
                    whiteSpace={'nowrap'}
                    minW={0}
                  >
                    {otherOwnerLabel}
                  </Box>
                </MyTooltip>
              </HStack>
              <Tag size={'sm'} flexShrink={0} colorScheme={'blue'} variant={'subtle'}>
                {t('common:had_auth_value')}
              </Tag>
            </Flex>
          )}

          {/* 1. 我的密钥 & 2. 团队密钥（与系统工具管理弹窗复用同一组件，支持增删改与单选） */}
          {parentId && (
            <ManagedToolSecretsList
              toolId={parentId}
              source={source}
              version={version}
              inputList={inputList}
              mySecrets={mySecrets}
              teamSecrets={teamSecrets}
              loading={loadingSecrets}
              hasSystemSecret={effectiveHasSystemSecret}
              selectable
              isTeamSelected={configType === SystemToolSecretInputTypeEnum.team}
              selectedSecretId={selectedSecretId}
              onSelectSecret={(id) => changeConfigType(SystemToolSecretInputTypeEnum.team, id)}
              onCreated={(created) => {
                setCreatedSecretsState((prev) => {
                  const prevItems = prev.scopeKey === toolScopeKey ? prev.items : [];
                  return {
                    scopeKey: toolScopeKey,
                    items: [created, ...prevItems.filter((item) => item.id !== created.id)]
                  };
                });
                if (created.available) {
                  changeConfigType(SystemToolSecretInputTypeEnum.team, created.id);
                }
              }}
              onUpdated={(updated) => {
                setCreatedSecretsState((prev) => {
                  if (prev.scopeKey !== toolScopeKey) return prev;
                  return {
                    scopeKey: toolScopeKey,
                    items: prev.items.map((item) => (item.id === updated.id ? updated : item))
                  };
                });
                if (
                  configType === SystemToolSecretInputTypeEnum.team &&
                  selectedSecretId === updated.id &&
                  updated.available
                ) {
                  changeConfigType(SystemToolSecretInputTypeEnum.team, updated.id);
                }
              }}
              onDeleted={(deletedId) => {
                setCreatedSecretsState((prev) => {
                  if (prev.scopeKey !== toolScopeKey) return prev;
                  return {
                    scopeKey: toolScopeKey,
                    items: prev.items.filter((item) => item.id !== deletedId)
                  };
                });
                if (
                  configType === SystemToolSecretInputTypeEnum.team &&
                  selectedSecretId === deletedId
                ) {
                  const nextMine = mySecrets.find(
                    (item) => item.id !== deletedId && item.available
                  );
                  if (nextMine) {
                    changeConfigType(SystemToolSecretInputTypeEnum.team, nextMine.id);
                    return;
                  }
                  const nextTeam = teamSecrets.find(
                    (item) => item.id !== deletedId && item.available
                  );
                  if (nextTeam) {
                    changeConfigType(SystemToolSecretInputTypeEnum.team, nextTeam.id);
                    return;
                  }
                  if (effectiveHasSystemSecret) {
                    changeConfigType(SystemToolSecretInputTypeEnum.system);
                    return;
                  }
                  changeConfigType(SystemToolSecretInputTypeEnum.manual);
                }
              }}
              onRefresh={refreshSecrets}
              sectionTitleFontSize={'xs'}
            />
          )}

          {/* 3. 系统密钥 */}
          {effectiveHasSystemSecret && (
            <Box
              borderRadius={'md'}
              border={'1px solid'}
              borderColor={
                configType === SystemToolSecretInputTypeEnum.system ? 'primary.600' : 'myGray.200'
              }
              bg={'white'}
              _hover={{ borderColor: 'primary.400' }}
            >
              <Flex
                as={'button'}
                type={'button'}
                data-mode={SystemToolSecretInputTypeEnum.system}
                w={'full'}
                p={3}
                textAlign={'left'}
                alignItems={'flex-start'}
                gap={2.5}
                cursor={'pointer'}
                aria-pressed={configType === SystemToolSecretInputTypeEnum.system}
                onClick={() => changeConfigType(SystemToolSecretInputTypeEnum.system)}
              >
                <Box mt={0.5}>
                  <SecretRadioDot isChecked={configType === SystemToolSecretInputTypeEnum.system} />
                </Box>
                <Box flex={1} minW={0}>
                  <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.900'}>
                    {t('app:system_secret')}
                  </Box>
                  <Box fontSize={'xs'} color={'myGray.500'} mt={1}>
                    {t('app:tool_active_system_config_desc')}
                  </Box>
                </Box>
              </Flex>
              {configType === SystemToolSecretInputTypeEnum.system && (
                <Box px={3} pb={3} pl={'38px'}>
                  {systemCostContent}
                </Box>
              )}
            </Box>
          )}

          {/* 4. 临时密钥 */}
          <Box
            borderRadius={'md'}
            border={'1px solid'}
            borderColor={
              configType === SystemToolSecretInputTypeEnum.manual ? 'primary.600' : 'myGray.200'
            }
            bg={'white'}
            _hover={{ borderColor: 'primary.400' }}
          >
            <Flex alignItems={'flex-start'} justifyContent={'space-between'} gap={2} p={3}>
              <Flex
                as={'button'}
                type={'button'}
                data-mode={SystemToolSecretInputTypeEnum.manual}
                flex={1}
                minW={0}
                textAlign={'left'}
                alignItems={'flex-start'}
                gap={2.5}
                cursor={'pointer'}
                aria-pressed={configType === SystemToolSecretInputTypeEnum.manual}
                onClick={() => {
                  if (configType !== SystemToolSecretInputTypeEnum.manual) {
                    changeConfigType(SystemToolSecretInputTypeEnum.manual);
                  }
                }}
              >
                <Box mt={0.5}>
                  <SecretRadioDot isChecked={configType === SystemToolSecretInputTypeEnum.manual} />
                </Box>
                <Box flex={1} minW={0}>
                  <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.900'}>
                    {t('app:manual_secret')}
                  </Box>
                  <Box fontSize={'xs'} color={'myGray.500'} mt={1}>
                    {t('app:tool_active_manual_config_desc')}
                  </Box>
                </Box>
              </Flex>
              <HStack spacing={1.5} flexShrink={0}>
                {(courseUrl || readmeUrl) && (
                  <UseGuideModal
                    title={t('app:manual_secret')}
                    iconSrc="key"
                    link={courseUrl}
                    readmeUrl={readmeUrl}
                  >
                    {({ onClick }) => (
                      <Button
                        type={'button'}
                        variant={'link'}
                        size={'xs'}
                        color={'primary.600'}
                        fontWeight={'500'}
                        leftIcon={<MyIcon name={'book'} w={'14px'} />}
                        onClick={onClick}
                      >
                        {t('app:secret_get_course')}
                      </Button>
                    )}
                  </UseGuideModal>
                )}
                {isCardExpanded(SystemToolSecretInputTypeEnum.manual)
                  ? renderCollapseButton()
                  : renderExpandButton(SystemToolSecretInputTypeEnum.manual)}
              </HStack>
            </Flex>

            {configType === SystemToolSecretInputTypeEnum.manual &&
              (!showExpandControl || isExpanded) && (
                <Box px={3} pb={3} pl={'38px'}>
                  {inputList.map((item, i) => {
                    const inputKey = `value.${item.key}.value` as any;
                    const value = getValues(`value.${item.key}`);
                    const fieldMode = getFieldMode(item.key, value);
                    const manualInputType = secretInputModeTypeMap[item.inputType];
                    const fieldReferenceList = filterReferenceListByInputType(
                      referenceList,
                      item.inputType
                    );
                    const fieldLabel = item.label;

                    return (
                      <Box key={item.key} mb={inputList.length - 1 === i ? 2 : 5}>
                        <Flex alignItems={'center'} mb={1}>
                          <FormLabel required={item.required} color={'myGray.600'}>
                            {fieldLabel}
                          </FormLabel>
                          {item.description && <QuestionTip label={item.description} />}
                          {renderReference && (
                            <Box ml={2} className="nodrag">
                              <NodeInputSelect
                                renderTypeList={[manualInputType, FlowNodeInputTypeEnum.reference]}
                                selectedType={
                                  fieldMode === 'reference'
                                    ? FlowNodeInputTypeEnum.reference
                                    : manualInputType
                                }
                                onChange={(mode) =>
                                  changeFieldMode(
                                    item.key,
                                    mode === FlowNodeInputTypeEnum.reference
                                      ? 'reference'
                                      : 'manual'
                                  )
                                }
                              />
                            </Box>
                          )}
                        </Flex>

                        {fieldMode === 'reference' ? (
                          <Controller
                            control={control}
                            name={`value.${item.key}` as any}
                            rules={{
                              validate: (val) => !item.required || !!getSecretReferenceValue(val)
                            }}
                            render={({ field: { value: referenceValue, onChange } }) =>
                              renderReference &&
                              (fieldReferenceList.length > 0 ||
                                !getSecretReferenceValue(referenceValue)?.[0]) ? (
                                renderReference({
                                  list: fieldReferenceList,
                                  value: getSecretReferenceValue(referenceValue),
                                  onSelect: (ref) => onChange(ref ? { ref } : null)
                                })
                              ) : (
                                <Box
                                  borderRadius={'6px'}
                                  border={'0.5px solid'}
                                  borderColor={'primary.200'}
                                  bg={'primary.50'}
                                  minH={8}
                                  px={3}
                                  display={'flex'}
                                  alignItems={'center'}
                                >
                                  {formatSecretReference(referenceValue) ||
                                    t('common:core.workflow.inputType.Reference')}
                                </Box>
                              )
                            }
                          />
                        ) : item.inputType === 'secret' ? (
                          <Controller
                            control={control}
                            name={`value.${item.key}` as any}
                            rules={{
                              validate: (value) =>
                                !item.required ||
                                !!getSecretPlainValue(value) ||
                                !!getSecretCipherValue(value)
                            }}
                            render={({ field: { value, onChange }, fieldState: { error } }) => (
                              <SecretValueInput
                                bg={'myGray.50'}
                                placeholder={item.placeholder ?? fieldLabel}
                                value={getSecretPlainValue(value) ?? ''}
                                isConfigured={!!getSecretCipherValue(value)}
                                isRequired={Boolean(item.required)}
                                onChange={(value) => onChange({ value })}
                                isInvalid={!!error}
                              />
                            )}
                          />
                        ) : item.inputType === 'input' ? (
                          <Controller
                            control={control}
                            name={inputKey}
                            rules={{
                              required: item.required
                            }}
                            render={({ field: { onChange, value }, fieldState: { error } }) => (
                              <Input
                                value={value ?? ''}
                                onChange={(e) => onChange(e.target.value)}
                                bg={'myGray.50'}
                                h={10}
                                py={0}
                                lineHeight={'normal'}
                                _placeholder={{ lineHeight: 'normal' }}
                                placeholder={item.placeholder ?? fieldLabel}
                                isInvalid={!!error}
                              />
                            )}
                          />
                        ) : (
                          <Controller
                            control={control}
                            name={inputKey}
                            rules={{
                              required:
                                item.required &&
                                secretInputTypeToInputType(item.inputType) !== InputTypeEnum.switch
                                  ? true
                                  : false,
                              validate:
                                item.required &&
                                secretInputTypeToInputType(item.inputType) === InputTypeEnum.switch
                                  ? (value) => value !== undefined && value !== null && value !== ''
                                  : undefined
                            }}
                            render={({ field: { onChange, value }, fieldState: { error } }) => {
                              return (
                                <InputRender
                                  inputType={secretInputTypeToInputType(item.inputType)}
                                  value={value}
                                  onChange={onChange}
                                  placeholder={
                                    item.inputType === 'numberInput'
                                      ? (item.placeholder ?? fieldLabel)
                                      : fieldLabel
                                  }
                                  bg={'myGray.50'}
                                  list={item.list}
                                  isInvalid={!!error}
                                />
                              );
                            }}
                          />
                        )}
                      </Box>
                    );
                  })}
                </Box>
              )}
          </Box>
        </VStack>
      </>
    </Box>
  );
};

const SecretInputModal = ({
  onClose,
  onSubmit,
  ...props
}: SecretInputFormProps & {
  onClose: () => void;
  onSubmit: (data: ToolParamsFormType) => void;
}) => {
  const { t } = useTranslation();
  const formId = React.useId();

  return (
    <MyModal
      isOpen
      title={t('workflow:tool_active_config')}
      onClose={onClose}
      closeOnOverlayClick={false}
      maxH={'90vh'}
      size={'md'}
      isCentered
      footer={
        <>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('common:Cancel')}
          </Button>
          <Button type={'submit'} form={formId} variant={'primary'}>
            {t('common:Confirm')}
          </Button>
        </>
      }
    >
      <SecretInputForm {...props} formId={formId} onSubmit={onSubmit} />
    </MyModal>
  );
};

export default SecretInputModal;
