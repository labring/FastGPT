import {
  Box,
  Button,
  Flex,
  HStack,
  Input,
  Skeleton,
  Tag,
  VStack,
  useDisclosure
} from '@chakra-ui/react';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { DEFAULT_USER_AVATAR } from '@fastgpt/global/common/system/constants';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import MyAvatar from '@fastgpt/web/components/common/Avatar';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import type { PluginToolSecretListItemType } from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import type { NodeTemplateListItemType } from '@fastgpt/global/core/workflow/type/node';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { InputTypeEnum } from '@/components/core/app/formRender/constant';
import UseGuideModal from '@/components/common/Modal/UseGuideModal';
import SecretValueInput from '@/components/common/secret/SecretValueInput';
import NodeInputSelect from '@fastgpt/web/components/core/workflow/NodeInputSelect';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import InlineSecretForm from './ToolSecret/InlineSecretForm';

export type ToolParamsFormType = {
  type: SystemToolSecretInputTypeEnum;
  secretId?: string;
  value?: Record<string, SecretInputValue>;
};

type SecretInputFormProps = {
  referenceList?: SecretReferenceList;
  renderReference?: (params: {
    list: SecretReferenceList;
    value?: ReferenceValueType;
    onSelect: (value?: ReferenceValueType) => void;
  }) => React.ReactElement;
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

const RadioDot = ({ isChecked, isDisabled }: { isChecked: boolean; isDisabled?: boolean }) => (
  <Flex
    w={'16px'}
    h={'16px'}
    borderRadius={'50%'}
    border={'1px solid'}
    borderColor={isChecked ? 'primary.600' : 'myGray.300'}
    bg={isChecked ? 'primary.50' : 'white'}
    alignItems={'center'}
    justifyContent={'center'}
    flexShrink={0}
    opacity={isDisabled ? 0.5 : 1}
  >
    {isChecked && <Box w={'8px'} h={'8px'} borderRadius={'50%'} bg={'primary.600'} />}
  </Flex>
);

export const SecretInputForm = ({
  referenceList = [],
  renderReference,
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
  showExpandControl = false,
  isExpanded = true,
  onToggleExpand,
  onSubmit
}: SecretInputFormProps) => {
  const { t, i18n } = useTranslation();
  const { isOpen: isSystemCostOpen, onToggle: onToggleSystemCost } = useDisclosure({
    defaultIsOpen: false
  });
  const inputList = inputConfig?.inputList || [];
  const [fieldModes, setFieldModes] = useState<Record<string, FieldMode>>({});
  const [isCreatingSecret, setIsCreatingSecret] = useState(false);

  const initialValue = inputConfig.value as ToolParamsFormType | undefined;
  const initialSelectedSecretId =
    initialValue?.type === SystemToolSecretInputTypeEnum.team ? initialValue.secretId : undefined;
  const userTouchedSelectionRef = useRef(false);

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

  const form = useForm<ToolParamsFormType>({
    defaultValues: (() => {
      const defaultValue = inputConfig.value as ToolParamsFormType | undefined;
      const defaultFields = defaultValue?.value;
      return normalizeFormValue(
        defaultValue
          ? {
              ...defaultValue,
              ...(defaultValue.type === SystemToolSecretInputTypeEnum.manual
                ? {
                    value: inputList.reduce(
                      (acc, item) => {
                        acc[item.key] = normalizeInputValue(
                          defaultFields?.[item.key],
                          item.inputType
                        );
                        return acc;
                      },
                      {} as Record<string, any>
                    )
                  }
                : {})
            }
          : {
              type: hasSystemSecret
                ? SystemToolSecretInputTypeEnum.system
                : SystemToolSecretInputTypeEnum.manual,
              value:
                inputList?.reduce(
                  (acc, item) => {
                    acc[item.key] = { value: '' };
                    return acc;
                  },
                  {} as Record<string, InputConfigType['value']>
                ) || {}
            }
      );
    })()
  });
  const { unregister, setValue, getValues, handleSubmit, control, register } = form;
  const configType = useWatch({ control, name: 'type' });
  const selectedSecretId = useWatch({ control, name: 'secretId' });
  const formValues = useWatch({ control });

  const {
    data: secretListData,
    loading: loadingSecrets,
    runAsync: refreshSecrets
  } = useRequest(
    async () => {
      if (!parentId) return null;
      return getPluginToolSecretList({
        toolId: parentId,
        source,
        version,
        selectedSecretId: initialSelectedSecretId
      });
    },
    {
      manual: false,
      refreshDeps: [parentId, source, version, initialSelectedSecretId],
      onSuccess(data) {
        // 首次未配置状态按产品优先级自动选中：团队密钥 > 我的密钥 > 系统密钥 > 临时密钥
        if (!data || initialValue || userTouchedSelectionRef.current) return;
        const firstAvailableTeam = data.teamSecrets.find((item) => item.available);
        if (firstAvailableTeam) {
          setValue('type', SystemToolSecretInputTypeEnum.team);
          setValue('secretId', firstAvailableTeam.id);
          setValue('value', undefined);
          onTypeChange?.(SystemToolSecretInputTypeEnum.team);
          return;
        }
        const firstAvailableMine = data.mySecrets.find((item) => item.available);
        if (firstAvailableMine) {
          setValue('type', SystemToolSecretInputTypeEnum.team);
          setValue('secretId', firstAvailableMine.id);
          setValue('value', undefined);
          onTypeChange?.(SystemToolSecretInputTypeEnum.team);
        }
      }
    }
  );

  const mySecrets = useMemo(() => secretListData?.mySecrets ?? [], [secretListData?.mySecrets]);
  const teamSecrets = useMemo(
    () => secretListData?.teamSecrets ?? [],
    [secretListData?.teamSecrets]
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
    !!selectedSecretStatus && (!selectedSecretStatus.exists || !selectedSecretStatus.available);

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

  const isCardExpanded = (type: SystemToolSecretInputTypeEnum) => configType === type && isExpanded;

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
        flexShrink={0}
        size={'xs'}
        h={'24px'}
        variant={'transparentBase'}
        color={'myGray.600'}
        leftIcon={<MyIcon name={'core/chat/chevronDown'} w={'12px'} color={'myGray.600'} />}
        px={2}
        onClick={(e) => {
          e.stopPropagation();
          expandCard(type);
        }}
      >
        {t('workflow:Unfold')}
      </Button>
    );
  };

  const renderCollapseButton = () => {
    if (!showExpandControl) return null;

    return (
      <Button
        size={'xs'}
        h={'24px'}
        variant={'transparentBase'}
        color={'myGray.600'}
        leftIcon={<MyIcon name={'core/chat/chevronUp'} w={'12px'} color={'myGray.600'} />}
        px={2}
        onClick={(e) => {
          e.stopPropagation();
          onToggleExpand?.(false);
        }}
      >
        {t('workflow:Fold')}
      </Button>
    );
  };

  const renderSecretTitle = ({
    type,
    title
  }: {
    type: SystemToolSecretInputTypeEnum;
    title: React.ReactNode;
  }) => (
    <Flex alignItems={'center'} justifyContent={'space-between'} gap={2} w={'full'} minW={0}>
      <Box minW={0} flex={1}>
        {title}
      </Box>
      {type === SystemToolSecretInputTypeEnum.manual &&
        (isCardExpanded(type) ? renderCollapseButton() : renderExpandButton(type))}
    </Flex>
  );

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
            aria-label={t(isSystemCostOpen ? 'workflow:Fold' : 'workflow:Unfold')}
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

  useEffect(() => {
    if (!onChange) return;

    onChange(normalizeFormValue(formValues as ToolParamsFormType));
  }, [formValues, onChange, normalizeFormValue]);

  const renderSecretOptionCard = ({
    item,
    showOwner
  }: {
    item: PluginToolSecretListItemType;
    showOwner?: boolean;
  }) => {
    const isChecked =
      configType === SystemToolSecretInputTypeEnum.team && selectedSecretId === item.id;
    const isDisabled = !item.available;

    const card = (
      <Flex
        key={item.id}
        alignItems={'center'}
        justifyContent={'space-between'}
        px={3}
        py={2.5}
        borderRadius={'md'}
        border={'1px solid'}
        borderColor={isChecked ? 'primary.600' : 'myGray.200'}
        bg={isChecked ? 'primary.50' : isDisabled ? 'myGray.50' : 'white'}
        opacity={isDisabled ? 0.55 : 1}
        cursor={isDisabled ? 'not-allowed' : 'pointer'}
        _hover={isDisabled ? undefined : { borderColor: 'primary.400' }}
        onClick={() => {
          if (isDisabled) return;
          changeConfigType(SystemToolSecretInputTypeEnum.team, item.id);
        }}
        gap={2}
      >
        <HStack spacing={2.5} minW={0} flex={1}>
          <RadioDot isChecked={isChecked} isDisabled={isDisabled} />
          <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.900'} noOfLines={1}>
            {item.name}
          </Box>
          {!showOwner && (
            <Tag
              size={'sm'}
              flexShrink={0}
              colorScheme={item.isShared ? 'green' : 'gray'}
              variant={'subtle'}
            >
              {item.isShared ? t('app:tool_secret_shared') : t('app:tool_secret_private')}
            </Tag>
          )}
        </HStack>

        {showOwner && (
          <HStack spacing={1.5} flexShrink={0}>
            <MyAvatar
              src={item.owner.avatar || DEFAULT_USER_AVATAR}
              w={'18px'}
              h={'18px'}
              borderRadius={'50%'}
            />
            <Box fontSize={'xs'} color={'myGray.600'} maxW={'110px'} noOfLines={1}>
              {item.owner.name}
            </Box>
          </HStack>
        )}
      </Flex>
    );

    if (isDisabled && item.missingRequiredKeys.length > 0) {
      return (
        <MyTooltip
          key={item.id}
          label={t('app:tool_secret_missing_fields_tip', {
            fields: item.missingRequiredKeys.join(', ')
          })}
        >
          {card}
        </MyTooltip>
      );
    }

    return card;
  };

  useEffect(() => {
    register('secretId', {
      validate: (val) =>
        configType !== SystemToolSecretInputTypeEnum.team || isTeamSecretSelectable(val)
    });
  }, [register, configType, isTeamSecretSelectable]);

  return (
    <Box
      as={onSubmit ? 'form' : 'div'}
      id={formId}
      onSubmit={onSubmit ? handleSubmit((data) => onSubmit(normalizeFormValue(data))) : undefined}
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
              onClick={() =>
                changeConfigType(SystemToolSecretInputTypeEnum.team, selectedSecretStatus.id)
              }
              gap={2}
            >
              <HStack spacing={2.5} minW={0}>
                <RadioDot
                  isChecked={
                    configType === SystemToolSecretInputTypeEnum.team &&
                    selectedSecretId === selectedSecretStatus.id
                  }
                />
                <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.900'} noOfLines={1}>
                  {t('app:tool_secret_selected_other_owner', {
                    owner: selectedSecretStatus.owner?.name || '',
                    name: selectedSecretStatus.name || ''
                  })}
                </Box>
              </HStack>
            </Flex>
          )}

          {/* 1. 我的密钥 */}
          {parentId && (
            <Box>
              <Flex alignItems={'center'} justifyContent={'space-between'} mb={2}>
                <Box fontSize={'xs'} fontWeight={'600'} color={'myGray.700'}>
                  {t('app:my_secret')}
                </Box>
                <Button
                  type="button"
                  size={'xs'}
                  variant={'whiteBase'}
                  leftIcon={<MyIcon name={'common/addLight'} w={'13px'} />}
                  onClick={() => setIsCreatingSecret(true)}
                >
                  {t('common:Add')}
                </Button>
              </Flex>

              <VStack align={'stretch'} spacing={2}>
                {isCreatingSecret && (
                  <InlineSecretForm
                    toolId={parentId}
                    source={source}
                    version={version}
                    inputList={inputList}
                    onCancel={() => setIsCreatingSecret(false)}
                    onSaved={async (created) => {
                      setIsCreatingSecret(false);
                      await refreshSecrets();
                      if (created.available) {
                        changeConfigType(SystemToolSecretInputTypeEnum.team, created.id);
                      }
                    }}
                  />
                )}

                {loadingSecrets ? (
                  <Skeleton h={10} borderRadius={'md'} />
                ) : mySecrets.length > 0 ? (
                  mySecrets.map((item) => renderSecretOptionCard({ item }))
                ) : (
                  !isCreatingSecret && (
                    <Flex
                      alignItems={'center'}
                      justifyContent={'center'}
                      py={3}
                      borderRadius={'md'}
                      border={'1px dashed'}
                      borderColor={'myGray.200'}
                      color={'myGray.500'}
                      fontSize={'xs'}
                      cursor={'pointer'}
                      _hover={{ borderColor: 'primary.400', color: 'primary.600' }}
                      onClick={() => setIsCreatingSecret(true)}
                    >
                      {t('app:tool_secret_empty_mine')}
                    </Flex>
                  )
                )}
              </VStack>
            </Box>
          )}

          {/* 2. 团队密钥 */}
          {parentId && (
            <Box>
              <Box fontSize={'xs'} fontWeight={'600'} color={'myGray.700'} mb={2}>
                {t('app:team_secret')}
              </Box>
              {loadingSecrets ? (
                <Skeleton h={10} borderRadius={'md'} />
              ) : teamSecrets.length > 0 ? (
                <VStack align={'stretch'} spacing={2}>
                  {teamSecrets.map((item) => renderSecretOptionCard({ item, showOwner: true }))}
                </VStack>
              ) : (
                <Flex
                  alignItems={'center'}
                  justifyContent={'center'}
                  py={3}
                  borderRadius={'md'}
                  border={'1px solid'}
                  borderColor={'myGray.150'}
                  bg={'myGray.25'}
                  color={'myGray.500'}
                  fontSize={'xs'}
                >
                  {t('app:tool_secret_empty_team')}
                </Flex>
              )}
            </Box>
          )}

          {/* 3. 系统密钥 */}
          {hasSystemSecret && (
            <Box
              data-mode={SystemToolSecretInputTypeEnum.system}
              p={3}
              borderRadius={'md'}
              border={'1px solid'}
              borderColor={
                configType === SystemToolSecretInputTypeEnum.system ? 'primary.600' : 'myGray.200'
              }
              bg={'white'}
              cursor={'pointer'}
              _hover={{ borderColor: 'primary.400' }}
              onClick={() => changeConfigType(SystemToolSecretInputTypeEnum.system)}
            >
              <Flex alignItems={'flex-start'} gap={2.5}>
                <Box mt={0.5}>
                  <RadioDot isChecked={configType === SystemToolSecretInputTypeEnum.system} />
                </Box>
                <Box flex={1} minW={0}>
                  {renderSecretTitle({
                    type: SystemToolSecretInputTypeEnum.system,
                    title: (
                      <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.900'}>
                        {t('app:system_secret')}
                      </Box>
                    )
                  })}
                  <Box fontSize={'xs'} color={'myGray.500'} mt={1}>
                    {t('app:tool_active_system_config_desc')}
                  </Box>
                  {configType === SystemToolSecretInputTypeEnum.system && (
                    <Box mt={2.5}>{systemCostContent}</Box>
                  )}
                </Box>
              </Flex>
            </Box>
          )}

          {/* 4. 临时密钥 */}
          <Box
            data-mode={SystemToolSecretInputTypeEnum.manual}
            p={3}
            borderRadius={'md'}
            border={'1px solid'}
            borderColor={
              configType === SystemToolSecretInputTypeEnum.manual ? 'primary.600' : 'myGray.200'
            }
            bg={'white'}
            cursor={'pointer'}
            _hover={{ borderColor: 'primary.400' }}
            onClick={() => {
              if (configType !== SystemToolSecretInputTypeEnum.manual) {
                changeConfigType(SystemToolSecretInputTypeEnum.manual);
              }
            }}
          >
            <Flex alignItems={'flex-start'} gap={2.5}>
              <Box mt={0.5}>
                <RadioDot isChecked={configType === SystemToolSecretInputTypeEnum.manual} />
              </Box>
              <Box flex={1} minW={0}>
                {renderSecretTitle({
                  type: SystemToolSecretInputTypeEnum.manual,
                  title:
                    courseUrl || readmeUrl ? (
                      <HStack
                        spacing={2}
                        color={'myGray.900'}
                        fontWeight={'500'}
                        whiteSpace={'nowrap'}
                        fontSize={'sm'}
                        lineHeight={1}
                      >
                        <Box>{t('app:manual_secret')}</Box>
                        <UseGuideModal
                          title={t('app:manual_secret')}
                          iconSrc="key"
                          link={courseUrl}
                          readmeUrl={readmeUrl}
                        >
                          {({ onClick }) => (
                            <HStack
                              spacing={1}
                              color={'primary.600'}
                              justifyContent={'flex-end'}
                              _hover={{
                                textDecoration: 'underline',
                                cursor: 'pointer'
                              }}
                              onClick={(e) => {
                                e.stopPropagation();
                                onClick();
                              }}
                            >
                              <MyIcon name={'book'} w={'14px'} />
                              <Box fontSize={'sm'}>{t('app:secret_get_course')}</Box>
                            </HStack>
                          )}
                        </UseGuideModal>
                      </HStack>
                    ) : (
                      <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.900'}>
                        {t('app:manual_secret')}
                      </Box>
                    )
                })}
                <Box fontSize={'xs'} color={'myGray.500'} mt={1}>
                  {t('app:tool_active_manual_config_desc')}
                </Box>

                {configType === SystemToolSecretInputTypeEnum.manual &&
                  (!showExpandControl || isExpanded) && (
                    <Box mt={3} cursor={'default'} onClick={(e) => e.stopPropagation()}>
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
                                    renderTypeList={[
                                      manualInputType,
                                      FlowNodeInputTypeEnum.reference
                                    ]}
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
                                  validate: (val) =>
                                    !item.required || !!getSecretReferenceValue(val)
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
                                    secretInputTypeToInputType(item.inputType) !==
                                      InputTypeEnum.switch
                                      ? true
                                      : false,
                                  validate:
                                    item.required &&
                                    secretInputTypeToInputType(item.inputType) ===
                                      InputTypeEnum.switch
                                      ? (value) =>
                                          value !== undefined && value !== null && value !== ''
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
            </Flex>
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
