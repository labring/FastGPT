import { Button, Flex, FormControl, FormErrorMessage, ModalBody, Box } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/common/MyModal';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import MyIcon from '@fastgpt/web/components/common/Icon';

import { childAppSystemKey } from '../FormComponent/ToolSelector/ToolSelectModal';
import {
  Controller,
  type Control,
  type UseFormGetValues,
  type UseFormReset,
  useForm,
  useWatch
} from 'react-hook-form';
import { mapSelectedDatasetsToIds } from '@fastgpt/global/common/workflow/input';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  FlowValueTypeMap
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import UseGuideModal from '@/components/common/Modal/UseGuideModal';
import InputRender from '@/components/core/app/formRender';
import { nodeInputTypeToInputType } from '@/components/core/app/formRender/utils';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import {
  parseToolParamsFormValue,
  SecretInputForm,
  type ToolParamsFormType
} from '@/pageComponents/app/tool/SecretInputModal';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import {
  createUnconfiguredSystemToolInputConfig,
  isUnconfiguredSystemToolInputConfig
} from '@fastgpt/global/core/app/tool/systemTool/secret';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { parseLocale } from '@fastgpt/global/common/i18n/utils';
import {
  getAgentToolSource,
  getSystemToolSecretToolId,
  isDebugToolSource,
  isTeamPluginSource,
  mergeToolSetChildDescriptions,
  splitCombineToolId
} from '@fastgpt/global/core/app/tool/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import type { FlowNodeTemplateType } from '@fastgpt/global/core/workflow/type/node';
import {
  canInputBeAgentGenerated,
  canInputBeConfiguredAsToolParam,
  canInputBeManuallyConfigured,
  formatJsonEditorValue,
  getToolInputManualRenderType,
  initToolInputTypeByDefaultMode,
  isAgentGeneratedToolInput,
  isToolInputValueConfigured,
  parseJsonEditorValue,
  stripToolInputDefaultMode
} from '@fastgpt/global/core/app/formEdit/utils';
import { getSelectedInputRenderType } from '@fastgpt/global/common/workflow/reference';
import Avatar from '@fastgpt/web/components/common/Avatar';
import NodeInputSelect from '@fastgpt/web/components/core/workflow/NodeInputSelect';
import MyTag from '@fastgpt/web/components/common/Tag/index';
import { useContextSelector } from 'use-context-selector';
import { AppContext } from '@/pageComponents/app/detail/context';
import MySelect from '@fastgpt/web/components/common/MySelect';
import { getClientToolPreviewNode } from '@/web/core/app/api/tool';
import { getAppVersionList } from '@/web/core/app/api/version';
import { getTeamToolVersions } from '@/web/core/plugin/team/api';
import type { SystemToolVersionType } from '@fastgpt/global/core/app/tool/systemTool/type/base';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import type { SelectedToolItemType } from '@fastgpt/global/core/app/formEdit/type';
import { getNodeToolSetList } from '../../WorkflowComponents/Flow/nodes/components/ToolSetList';
import { inheritToolInputConfig } from '../FormComponent/ToolSelector/utils';
import { validateToolInputValue } from '@fastgpt/global/core/app/tool/runtime';
import { isSecretValueConfigured } from '@fastgpt/global/common/secret/utils';
import { normalizeToolInputValue } from '@fastgpt/global/core/app/tool/systemTool/codec';

const inputTypeFormKey = (key: string) => `__input_type__${key}`;
// developerInputType 即全局的 manualRenderType：Agent 配置里“手动输入”实际使用的那个控件。
const developerInputTypeFormKey = (key: string) => `__developer_input_type__${key}`;

/** 工具配置中的 JSON Editor 和数字输入框在空白时按未配置处理；JSON Editor 保留编辑文本，校验和提交时解析。 */
export const parseConfigInputValue = ({
  inputType,
  value
}: {
  inputType?: FlowNodeInputTypeEnum;
  value: unknown;
}) => {
  if (inputType === FlowNodeInputTypeEnum.JSONEditor) {
    return typeof value === 'string' && value.trim() === ''
      ? { success: true as const, value: undefined }
      : parseJsonEditorValue(value);
  }
  if (
    inputType === FlowNodeInputTypeEnum.numberInput &&
    typeof value === 'string' &&
    value.trim() === ''
  ) {
    return { success: true as const, value: undefined };
  }

  if (inputType === FlowNodeInputTypeEnum.selectDataset && Array.isArray(value)) {
    if (value.length === 0) {
      return { success: true as const, value: undefined };
    }
    return {
      success: true as const,
      value: mapSelectedDatasetsToIds(value)
    };
  }

  return { success: true as const, value };
};

/** 校验工具配置表单项；空白 JSON Editor 或清空后的数字输入框在非必填时按未配置放行。 */
export const validateConfigInputValue = ({
  input,
  inputType,
  value,
  jsonParseErrorText
}: {
  input: FlowNodeTemplateType['inputs'][number];
  inputType?: FlowNodeInputTypeEnum;
  value: unknown;
  jsonParseErrorText: string;
}) => {
  if (input.required && !isToolInputValueConfigured({ input, value })) return false;

  const configuredValue = value ?? input.defaultValue;
  if (configuredValue === undefined) return true;

  const parsedValue = parseConfigInputValue({ inputType, value: configuredValue });
  if (!parsedValue.success) return jsonParseErrorText;
  if (parsedValue.value === undefined) return !input.required;

  const validationResult = validateToolInputValue({
    schema: input.customJsonSchema,
    value: parsedValue.value
  });
  return validationResult.success || validationResult.errors.join('; ');
};

/** 归一化工具配置提交值；空白数字输入与空白 JSON Editor 统一存为 undefined。 */
export const resolveConfigInputSubmitValue = ({
  inputType,
  formValue,
  fallbackValue
}: {
  inputType?: FlowNodeInputTypeEnum;
  formValue: unknown;
  fallbackValue: unknown;
}) => {
  if (inputType === FlowNodeInputTypeEnum.agentGenerated) return undefined;

  const configuredValue = formValue ?? fallbackValue;
  const parsedValue = parseConfigInputValue({
    inputType,
    value: configuredValue
  });
  // 编辑文本持久化以兼容历史配置；空白输入统一表示未配置。
  return parsedValue.success && parsedValue.value === undefined ? undefined : configuredValue;
};

type ToolSetListItemType = {
  name: string;
  description?: string;
};

const buildConfigRenderTypeList = ({
  developerInputType,
  canAgentGenerated,
  canManuallyConfigure,
  renderTypeList
}: {
  developerInputType?: FlowNodeInputTypeEnum;
  canAgentGenerated: boolean;
  canManuallyConfigure: boolean;
  renderTypeList: FlowNodeInputTypeEnum[];
}): FlowNodeInputTypeEnum[] => {
  const developerRenderTypeList = renderTypeList.filter(
    (type) => type !== FlowNodeInputTypeEnum.agentGenerated
  );
  const configDeveloperRenderTypeList = canManuallyConfigure
    ? Array.from(
        new Set([...(developerInputType ? [developerInputType] : []), ...developerRenderTypeList])
      )
    : developerRenderTypeList;

  if (!canAgentGenerated) {
    return configDeveloperRenderTypeList;
  }

  return Array.from(
    new Set([FlowNodeInputTypeEnum.agentGenerated, ...configDeveloperRenderTypeList])
  );
};

const buildConfigInputTypeState = ({
  selectedInputType,
  developerInputType,
  canAgentGenerated,
  renderTypeList
}: {
  selectedInputType?: FlowNodeInputTypeEnum;
  developerInputType?: FlowNodeInputTypeEnum;
  canAgentGenerated: boolean;
  renderTypeList: FlowNodeInputTypeEnum[];
}) => {
  const canManuallyConfigure = canInputBeManuallyConfigured({ renderTypeList });
  const finalRenderTypeList = buildConfigRenderTypeList({
    developerInputType,
    canAgentGenerated,
    canManuallyConfigure,
    renderTypeList
  });
  const selectedRenderType =
    canAgentGenerated && selectedInputType === FlowNodeInputTypeEnum.agentGenerated
      ? FlowNodeInputTypeEnum.agentGenerated
      : canManuallyConfigure
        ? (developerInputType ?? finalRenderTypeList[0])
        : canAgentGenerated
          ? FlowNodeInputTypeEnum.agentGenerated
          : finalRenderTypeList[0];
  return {
    renderTypeList: finalRenderTypeList,
    selectedType: selectedRenderType
  };
};

const shouldShowConfigInput = (input: FlowNodeTemplateType['inputs'][number]) =>
  input.key === NodeInputKeyEnum.systemInputConfig ||
  (!childAppSystemKey.includes(input.key) && canInputBeConfiguredAsToolParam(input));

const shouldRenderConfigInput = (input: FlowNodeTemplateType['inputs'][number]) =>
  shouldShowConfigInput(input) && input.key !== NodeInputKeyEnum.systemInputConfig;

const getSecretInput = (tool: FlowNodeTemplateType) =>
  tool.inputs.find((input) => input.key === NodeInputKeyEnum.systemInputConfig && input.inputList);

const getSecretInputFormValue = ({
  value,
  hasSystemSecret
}: {
  value?: ToolParamsFormType;
  hasSystemSecret: boolean;
}) => {
  const type =
    value?.type === SystemToolSecretInputTypeEnum.system && !hasSystemSecret
      ? SystemToolSecretInputTypeEnum.manual
      : (value?.type ??
        (hasSystemSecret
          ? SystemToolSecretInputTypeEnum.system
          : SystemToolSecretInputTypeEnum.manual));

  return {
    ...(value ?? {}),
    type
  } satisfies ToolParamsFormType;
};

const getConfigFormValues = (tool: FlowNodeTemplateType) =>
  tool.inputs.reduce(
    (acc, input) => {
      const normalizedInput = initToolInputTypeByDefaultMode(input, {
        allowUserChatInputAgentGenerated: true
      });
      const canManuallyConfigure = canInputBeManuallyConfigured(normalizedInput);
      const developerInputType = canManuallyConfigure
        ? getToolInputManualRenderType(normalizedInput)
        : undefined;
      const inputValue = input.value ?? input.defaultValue;
      const jsonEditorInputValue = input.value !== undefined ? input.value : input.defaultValue;
      const parsedSecretValue =
        input.key === NodeInputKeyEnum.systemInputConfig
          ? parseToolParamsFormValue(inputValue, input.inputList)
          : undefined;
      acc[input.key] =
        input.key === NodeInputKeyEnum.systemInputConfig
          ? isUnconfiguredSystemToolInputConfig(inputValue)
            ? createUnconfiguredSystemToolInputConfig()
            : parsedSecretValue !== undefined
              ? getSecretInputFormValue({
                  value: parsedSecretValue,
                  hasSystemSecret: tool.hasSystemSecret === true
                })
              : undefined
          : developerInputType === FlowNodeInputTypeEnum.JSONEditor
            ? formatJsonEditorValue(jsonEditorInputValue)
            : inputValue;
      acc[inputTypeFormKey(input.key)] = isAgentGeneratedToolInput(normalizedInput)
        ? FlowNodeInputTypeEnum.agentGenerated
        : (developerInputType ?? getSelectedInputRenderType(normalizedInput));
      acc[developerInputTypeFormKey(input.key)] = developerInputType;
      return acc;
    },
    {} as Record<string, any>
  );

const getToolVersionText = (tool: FlowNodeTemplateType) => tool.versionLabel || tool.version || '';

const canShowVersionSelect = (tool: FlowNodeTemplateType) => {
  if (!tool.pluginId || isDebugToolSource(tool.source)) return false;

  const { source } = splitCombineToolId(tool.pluginId);
  return source !== AppToolSourceEnum.mcp && source !== AppToolSourceEnum.http;
};

export const mergeConfiguredTool = ({
  nextTool,
  prevTool,
  formValues,
  uiLocale
}: {
  nextTool: FlowNodeTemplateType;
  prevTool: SelectedToolItemType;
  formValues: Record<string, any>;
  uiLocale?: localeType;
}): SelectedToolItemType => {
  // 切换版本时，新版本新增的系统工具参数也需要按工具定义恢复默认输入方式。
  const sourceTool = {
    ...prevTool,
    inputs: prevTool.inputs.map((input) => ({
      ...input,
      selectedType: formValues[inputTypeFormKey(input.key)] ?? input.selectedType,
      value: formValues[input.key] ?? input.value
    }))
  };
  const inheritedNextTool = inheritToolInputConfig({
    tool: nextTool,
    sourceTool
  });

  const mergedTool = {
    ...inheritedNextTool,
    inputs: inheritedNextTool.inputs.map((input) => {
      const selectedInputType = input.renderTypeList.includes(
        formValues[inputTypeFormKey(input.key)]
      )
        ? formValues[inputTypeFormKey(input.key)]
        : input.selectedType;
      const formDeveloperInputType = formValues[developerInputTypeFormKey(input.key)];
      const developerInputType = input.renderTypeList.includes(formDeveloperInputType)
        ? formDeveloperInputType
        : getToolInputManualRenderType(input);

      return {
        ...input,
        ...buildConfigInputTypeState({
          selectedInputType,
          developerInputType,
          renderTypeList: input.renderTypeList,
          canAgentGenerated: canInputBeAgentGenerated(input)
        }),
        value: input.value
      };
    })
  };

  const { metadataLocale: _nextMetadataLocale, ...mergedToolRest } = mergedTool;
  void _nextMetadataLocale;
  const toolConfig = mergedTool.toolConfig
    ? mergeToolSetChildDescriptions({
        savedToolConfig: prevTool.toolConfig,
        templateToolConfig: mergedTool.toolConfig,
        preserveSavedSystemChildName: !prevTool.metadataLocale && (!uiLocale || uiLocale === 'en')
      })
    : prevTool.toolConfig;

  return {
    ...mergedToolRest,
    ...(prevTool.metadataLocale !== undefined ? { metadataLocale: prevTool.metadataLocale } : {}),
    name: prevTool.name ?? mergedTool.name,
    intro: prevTool.intro ?? mergedTool.intro,
    ...(toolConfig !== undefined ? { toolConfig } : {})
  };
};

const getOutputValueTypeText = (output: FlowNodeTemplateType['outputs'][number]) => {
  if (output.valueType && FlowValueTypeMap[output.valueType]) {
    return FlowValueTypeMap[output.valueType].label;
  }
  return output.valueDesc || output.type || '';
};

const hasToolSetConfig = (tool: FlowNodeTemplateType) =>
  tool.flowNodeType === FlowNodeTypeEnum.toolSet ||
  !!tool.toolConfig?.mcpToolSet ||
  !!tool.toolConfig?.httpToolSet ||
  !!tool.toolConfig?.systemToolSet;

const isManualSecretConfigured = (value?: ToolParamsFormType) =>
  value?.type === SystemToolSecretInputTypeEnum.manual &&
  Object.values(value.value ?? {}).some(isSecretValueConfigured);

const getSecretInputInitialExpanded = ({
  value,
  hasSystemSecret
}: {
  value?: ToolParamsFormType;
  hasSystemSecret: boolean;
}) => !hasSystemSecret && !isManualSecretConfigured(value);

const isSecretInputConfigValid = ({
  input,
  value,
  hasSystemSecret
}: {
  input: FlowNodeTemplateType['inputs'][number];
  value?: ToolParamsFormType;
  hasSystemSecret: boolean;
}) => {
  if (!value) return false;
  if (value.type === SystemToolSecretInputTypeEnum.system) return hasSystemSecret;
  if (value.type === SystemToolSecretInputTypeEnum.team) {
    return typeof value.secretId === 'string' && value.secretId.trim().length > 0;
  }

  return (input.inputList || []).every((item) => {
    if (!item.required) return true;

    const fieldValue = value.value?.[item.key];
    return isSecretValueConfigured(
      normalizeToolInputValue({ value: fieldValue, inputType: item.inputType })
    );
  });
};

const CardSection = ({ children }: { children: React.ReactNode }) => (
  <Box bg={'white'} border={'1px solid'} borderColor={'myGray.150'} borderRadius={'8px'} p={4}>
    {children}
  </Box>
);

const SmallSectionLabel = ({ children }: { children: React.ReactNode }) => (
  <Box
    fontSize={'10px'}
    lineHeight={'14px'}
    fontWeight={'500'}
    color={'myGray.400'}
    letterSpacing={'0.2px'}
  >
    {children}
  </Box>
);

const ToolHeaderCard = ({
  tool,
  reset,
  getValues,
  onChangeTool
}: {
  tool: SelectedToolItemType;
  reset: UseFormReset<Record<string, any>>;
  getValues: UseFormGetValues<Record<string, any>>;
  onChangeTool: (tool: SelectedToolItemType) => void;
}) => {
  const { t } = useSafeTranslation();

  return (
    <CardSection>
      <Flex flexDirection={'column'} gap={2}>
        <Flex alignItems={'center'} justifyContent={'space-between'} minH={'36px'} gap={3}>
          <Flex alignItems={'center'} gap={2} minW={0}>
            <Avatar src={tool.avatar} w={'24px'} h={'24px'} borderRadius={'sm'} />
            <Flex alignItems={'center'} gap={2} minW={0}>
              <Box
                color={'myGray.900'}
                fontSize={'14px'}
                lineHeight={'20px'}
                className="textEllipsis"
              >
                {t(tool.name)}
              </Box>
              {!!(tool?.courseUrl || tool?.readmeUrl || tool?.userGuide) && (
                <UseGuideModal
                  title={tool?.name}
                  iconSrc={tool?.avatar}
                  text={tool?.userGuide}
                  link={tool?.courseUrl}
                  readmeUrl={tool?.readmeUrl}
                >
                  {({ onClick }) => (
                    <MyIcon
                      name={'book'}
                      w={'16px'}
                      color={'primary.600'}
                      cursor={'pointer'}
                      flexShrink={0}
                      onClick={onClick}
                    />
                  )}
                </UseGuideModal>
              )}
            </Flex>
          </Flex>
          <ToolVersionSelect
            tool={tool}
            reset={reset}
            getValues={getValues}
            onChangeTool={onChangeTool}
          />
        </Flex>
        {tool.intro && (
          <Box color={'myGray.500'} fontSize={'14px'} lineHeight={'20px'} className="textEllipsis">
            {t(tool.intro)}
          </Box>
        )}
      </Flex>
    </CardSection>
  );
};

const AgentGeneratedPlaceholder = () => {
  const { t } = useSafeTranslation();

  return (
    <Flex
      h={'40px'}
      alignItems={'center'}
      px={3}
      bg={'myGray.25'}
      border={'base'}
      borderColor={'myGray.100'}
      borderRadius={'md'}
      color={'myGray.400'}
      fontSize={'sm'}
    >
      {t('common:core.workflow.inputType.agentGeneratedInputPlaceholder')}
    </Flex>
  );
};

const ConfigValueInput = ({
  input,
  control
}: {
  input: FlowNodeTemplateType['inputs'][number];
  control: Control<Record<string, any>>;
}) => {
  const { t } = useSafeTranslation();
  const appId = useContextSelector(AppContext, (v) => v.appId);
  const selectedInputType = useWatch({
    control,
    name: inputTypeFormKey(input.key)
  }) as FlowNodeInputTypeEnum | undefined;
  const developerInputType = useWatch({
    control,
    name: developerInputTypeFormKey(input.key)
  }) as FlowNodeInputTypeEnum | undefined;

  const isAgentGenerated = selectedInputType === FlowNodeInputTypeEnum.agentGenerated;
  const inputType = developerInputType ?? FlowNodeInputTypeEnum.input;

  if (isAgentGenerated) {
    return <AgentGeneratedPlaceholder />;
  }

  return (
    <Controller
      control={control}
      name={input.key}
      rules={{
        validate: (value) =>
          validateConfigInputValue({
            input,
            inputType,
            value,
            jsonParseErrorText: t('common:json_parse_error')
          })
      }}
      render={({ field: { onChange, value }, fieldState: { error } }) => {
        return (
          <FormControl isInvalid={!!error}>
            <InputRender
              {...input}
              appId={appId || undefined}
              isRichText={false}
              isInvalid={!!error}
              inputType={nodeInputTypeToInputType([inputType])}
              value={value}
              onChange={onChange}
            />
            {error?.message && <FormErrorMessage>{error.message}</FormErrorMessage>}
          </FormControl>
        );
      }}
    />
  );
};

const SecretInputControl = ({
  input,
  control,
  configTool
}: {
  input: FlowNodeTemplateType['inputs'][number];
  control: Control<Record<string, any>>;
  configTool: FlowNodeTemplateType;
}) => {
  const appId = useContextSelector(AppContext, (v) => v?.appId) || undefined;
  const hasSystemSecret =
    !isTeamPluginSource(getAgentToolSource(configTool)) && configTool.hasSystemSecret === true;
  const initialValue = parseToolParamsFormValue(input.value, input.inputList);
  const [isExpanded, setIsExpanded] = useState(() =>
    getSecretInputInitialExpanded({ value: initialValue, hasSystemSecret })
  );
  const teamSecretValidRef = useRef(true);
  const handleTeamSecretValidityChange = useCallback((valid: boolean) => {
    teamSecretValidRef.current = valid;
  }, []);

  return (
    <Controller
      control={control}
      name={input.key}
      rules={{
        validate: (value) => {
          // 显式未激活态允许用户仅修改普通参数并保存，不强迫启用或自动切换密钥。
          if (isUnconfiguredSystemToolInputConfig(value)) {
            return true;
          }
          const val = parseToolParamsFormValue(value, input.inputList);
          if (val?.type === SystemToolSecretInputTypeEnum.team && !teamSecretValidRef.current) {
            return false;
          }
          return isSecretInputConfigValid({
            input,
            value: val,
            hasSystemSecret
          });
        }
      }}
      render={({ field: { onChange, value } }) => {
        const val = isUnconfiguredSystemToolInputConfig(value)
          ? value
          : parseToolParamsFormValue(value, input.inputList);
        const secretToolId = getSystemToolSecretToolId(configTool);
        const secretSource = getAgentToolSource(configTool);

        return (
          <SecretInputForm
            key={`${secretToolId || ''}:${secretSource || ''}:${configTool?.version || ''}`}
            appId={appId}
            isFolder={configTool?.isFolder}
            inputConfig={{
              ...input,
              value: val
            }}
            hasSystemSecret={hasSystemSecret}
            secretCost={configTool?.systemKeyCost}
            courseUrl={configTool?.courseUrl}
            readmeUrl={configTool?.readmeUrl}
            parentId={secretToolId}
            source={secretSource}
            version={configTool?.version}
            showTitle={false}
            showExpandControl
            isExpanded={isExpanded}
            onChange={onChange}
            onTeamSecretValidityChange={handleTeamSecretValidityChange}
            onToggleExpand={setIsExpanded}
            onTypeChange={(type) => {
              setIsExpanded(type === SystemToolSecretInputTypeEnum.manual);
            }}
          />
        );
      }}
    />
  );
};

const ConfigInputRow = ({
  input,
  control
}: {
  input: FlowNodeTemplateType['inputs'][number];
  control: Control<Record<string, any>>;
}) => {
  const { t } = useSafeTranslation();
  const canAgentGenerated = canInputBeAgentGenerated(input);
  const canManuallyConfigure = canInputBeManuallyConfigured(input);
  const developerInputType = canManuallyConfigure ? getToolInputManualRenderType(input) : undefined;
  const selectableRenderTypeList = canAgentGenerated
    ? [FlowNodeInputTypeEnum.agentGenerated, ...(developerInputType ? [developerInputType] : [])]
    : developerInputType
      ? [developerInputType]
      : [];

  return (
    <Box w={'full'}>
      <Flex alignItems={'center'} minH={'32px'} gap={2}>
        <Flex alignItems={'center'} minW={0}>
          <FormLabel required={input.required} color={'myGray.600'}>
            {t(input.label)}
          </FormLabel>
          {input.description && <QuestionTip ml={1} label={t(input.description)} />}
        </Flex>

        {selectableRenderTypeList.length > 1 && (
          <Controller
            control={control}
            name={inputTypeFormKey(input.key)}
            render={({ field: { value, onChange } }) => (
              <NodeInputSelect
                renderTypeList={selectableRenderTypeList}
                selectedType={value}
                onChange={(type) => onChange(type)}
                isAgentGeneratedMode
              />
            )}
          />
        )}
      </Flex>

      <Box mt={1.5}>
        <ConfigValueInput input={input} control={control} />
      </Box>
    </Box>
  );
};

const ConfigOutputRow = ({ output }: { output: FlowNodeTemplateType['outputs'][number] }) => {
  const { t } = useSafeTranslation();
  const valueTypeText = getOutputValueTypeText(output);

  return (
    <Flex alignItems={'center'} minH={'32px'} gap={2}>
      <Flex alignItems={'center'}>
        <FormLabel required={output.required} color={'myGray.600'}>
          {t(output.label)}
        </FormLabel>
        {output.description && <QuestionTip ml={1} label={t(output.description)} />}
      </Flex>
      {!!valueTypeText && (
        <MyTag colorSchema="gray" type="borderFill">
          {t(valueTypeText)}
        </MyTag>
      )}
    </Flex>
  );
};

const SecretConfigSection = ({
  input,
  control,
  configTool
}: {
  input?: FlowNodeTemplateType['inputs'][number];
  control: Control<Record<string, any>>;
  configTool: FlowNodeTemplateType;
}) => {
  const { t } = useSafeTranslation();

  if (!input) return null;

  return (
    <CardSection>
      <Flex flexDirection={'column'} gap={4}>
        <SmallSectionLabel>{t('common:secret_key')}</SmallSectionLabel>
        <SecretInputControl input={input} control={control} configTool={configTool} />
      </Flex>
    </CardSection>
  );
};

const ToolSetListCard = ({ tool }: { tool: FlowNodeTemplateType }) => {
  const { t } = useSafeTranslation();
  const toolList = getNodeToolSetList(tool) as ToolSetListItemType[];

  if (toolList.length === 0) return null;

  return (
    <CardSection>
      <Flex flexDirection={'column'} gap={4}>
        <SmallSectionLabel>{t('app:MCP_tools_list')}</SmallSectionLabel>
        <Flex
          flexDirection={'column'}
          gap={2}
          maxH={'260px'}
          overflowY={'auto'}
          overflowX={'hidden'}
        >
          {toolList.map((item, index) => (
            <Flex
              key={`${item.name}-${index}`}
              gap={'10px'}
              alignItems={'flex-start'}
              pb={2}
              borderBottom={index === toolList.length - 1 ? 'none' : '1px solid'}
              borderColor={'myGray.200'}
            >
              <Flex
                w={'24px'}
                h={'24px'}
                alignItems={'center'}
                justifyContent={'center'}
                flexShrink={0}
                color={'myGray.500'}
                fontSize={'16px'}
                lineHeight={'24px'}
                fontWeight={'500'}
              >
                {index + 1 < 10 ? `0${index + 1}` : index + 1}
              </Flex>
              <Box minW={0} flex={1}>
                <Box
                  color={'#24282C'}
                  fontSize={'14px'}
                  lineHeight={'20px'}
                  className="textEllipsis"
                >
                  {item.name}
                </Box>
                <Box
                  mt={1}
                  color={'myGray.500'}
                  fontSize={'12px'}
                  lineHeight={'16px'}
                  className="textEllipsis"
                >
                  {item.description || t('app:tools_no_description')}
                </Box>
              </Box>
            </Flex>
          ))}
        </Flex>
      </Flex>
    </CardSection>
  );
};

const InputConfigSection = ({
  inputs,
  control
}: {
  inputs: FlowNodeTemplateType['inputs'];
  control: Control<Record<string, any>>;
}) => {
  const { t } = useSafeTranslation();

  if (inputs.length === 0) return null;

  return (
    <CardSection>
      <Flex flexDirection={'column'} gap={4}>
        <SmallSectionLabel>{t('common:Input')}</SmallSectionLabel>
        <Flex flexDirection={'column'} gap={4}>
          {inputs.map((input) => (
            <ConfigInputRow key={input.key} input={input} control={control} />
          ))}
        </Flex>
      </Flex>
    </CardSection>
  );
};

const OutputConfigSection = ({ outputs }: { outputs: FlowNodeTemplateType['outputs'] }) => {
  const { t } = useSafeTranslation();

  if (outputs.length === 0) return null;

  return (
    <CardSection>
      <Flex flexDirection={'column'} gap={4}>
        <SmallSectionLabel>{t('common:Output')}</SmallSectionLabel>
        <Flex flexDirection={'column'} gap={4}>
          {outputs.map((output) => (
            <ConfigOutputRow key={output.key} output={output} />
          ))}
        </Flex>
      </Flex>
    </CardSection>
  );
};

const ToolVersionSelect = ({
  tool,
  reset,
  getValues,
  onChangeTool
}: {
  tool: SelectedToolItemType;
  reset: UseFormReset<Record<string, any>>;
  getValues: UseFormGetValues<Record<string, any>>;
  onChangeTool: (tool: SelectedToolItemType) => void;
}) => {
  const { t, i18n } = useSafeTranslation();
  const toolSource = useMemo(
    () => (tool.pluginId ? splitCombineToolId(tool.pluginId).source : undefined),
    [tool.pluginId]
  );

  const {
    runAsync: loadVersions,
    data: versionList = [],
    loading: isLoadingVersions
  } = useRequest(
    async () => {
      if (!tool.pluginId || !canShowVersionSelect(tool)) return [];

      const { authAppId } = splitCombineToolId(tool.pluginId);
      if (toolSource === AppToolSourceEnum.personal) {
        if (!authAppId) return [];

        const { list = [] } = await getAppVersionList({
          appId: authAppId,
          isPublish: true,
          offset: 0,
          pageSize: 100
        });

        return list.map<SystemToolVersionType>((item) => ({
          version: item._id,
          versionDescription: item.versionName
        }));
      }

      return getTeamToolVersions({
        toolId: tool.pluginId,
        source: 'system'
      });
    },
    {
      refreshDeps: [tool.pluginId, toolSource]
    }
  );

  const { runAsync: updateVersion, loading: isUpdatingVersion } = useRequest(
    async (versionId: string) => {
      if (!tool.pluginId) return;

      const nextTool = await getClientToolPreviewNode({
        appId: tool.pluginId,
        versionId,
        source: tool.source,
        ...(tool.metadataLocale ? { lang: tool.metadataLocale } : {})
      });
      const mergedTool = mergeConfiguredTool({
        nextTool,
        prevTool: tool,
        formValues: getValues(),
        uiLocale: parseLocale(i18n.language)
      });

      reset(getConfigFormValues(mergedTool));
      onChangeTool(mergedTool);
    },
    {
      refreshDeps: [tool, getValues, onChangeTool, reset, i18n.language]
    }
  );

  const renderVersionList = useMemo(
    () => [
      {
        label: t('app:keep_the_latest'),
        value: ''
      },
      ...versionList.map((item) => ({
        label: item.version,
        value: item.version
      }))
    ],
    [t, versionList]
  );

  const valueLabel = useMemo(
    () => (
      <Flex alignItems={'center'} gap={0.5} minW={0} overflow={'hidden'} whiteSpace={'nowrap'}>
        <Box minW={0} className={'textEllipsis'}>
          {!tool.version ? t('app:keep_the_latest') : tool.versionLabel}
        </Box>
        {tool.isLatestVersion === false && (
          <MyTag
            type="fill"
            colorSchema={'adora'}
            fontSize={'mini'}
            borderRadius={'lg'}
            flexShrink={0}
          >
            {t('app:not_the_newest')}
          </MyTag>
        )}
      </Flex>
    ),
    [t, tool.isLatestVersion, tool.version, tool.versionLabel]
  );

  if (!canShowVersionSelect(tool)) {
    return getToolVersionText(tool) ? (
      <Button
        variant={'whiteBase'}
        size={'sm'}
        h={'36px'}
        minW={'79px'}
        px={3}
        whiteSpace={'nowrap'}
      >
        {getToolVersionText(tool)}
      </Button>
    ) : null;
  }

  return (
    <MySelect
      value={tool.version}
      onChange={updateVersion}
      isLoading={isUpdatingVersion || isLoadingVersions}
      customOnOpen={loadVersions}
      placeholder={tool.versionLabel}
      variant={'whitePrimaryOutline'}
      size={'sm'}
      width={'180px'}
      h={'36px'}
      minH={'36px'}
      borderRadius={'6px'}
      whiteSpace={'nowrap'}
      wordBreak={'keep-all'}
      list={renderVersionList}
      valueLabel={valueLabel}
    />
  );
};

const ConfigToolModal = ({
  configTool,
  onCloseConfigTool,
  onAddTool
}: {
  configTool: SelectedToolItemType;
  onCloseConfigTool: () => void;
  onAddTool: (tool: SelectedToolItemType) => void;
}) => {
  const { t } = useSafeTranslation();
  const [editingTool, setEditingTool] = useState(configTool);

  const visibleConfigInputs = useMemo(
    () => editingTool.inputs.filter(shouldRenderConfigInput),
    [editingTool.inputs]
  );
  const secretInput = useMemo(() => getSecretInput(editingTool), [editingTool]);
  const visibleOutputs = useMemo(
    () => editingTool.outputs.filter((output) => output.type !== FlowNodeOutputTypeEnum.hidden),
    [editingTool.outputs]
  );
  const isToolSet = hasToolSetConfig(editingTool);

  const { handleSubmit, control, reset, getValues } = useForm({
    defaultValues: getConfigFormValues(editingTool)
  });

  const onSubmit = handleSubmit((data) => {
    const nextTool: SelectedToolItemType = {
      ...editingTool,
      inputs: editingTool.inputs.map((input) => {
        if (!shouldShowConfigInput(input)) {
          return stripToolInputDefaultMode(input);
        }

        const inputTypeState = buildConfigInputTypeState({
          selectedInputType: data[inputTypeFormKey(input.key)],
          developerInputType: data[developerInputTypeFormKey(input.key)],
          renderTypeList: input.renderTypeList,
          canAgentGenerated: canInputBeAgentGenerated(input)
        });

        return stripToolInputDefaultMode({
          ...input,
          ...inputTypeState,
          value: resolveConfigInputSubmitValue({
            inputType: inputTypeState.selectedType,
            formValue: data[input.key],
            fallbackValue: input.value
          })
        });
      })
    };

    onAddTool(nextTool);
    onCloseConfigTool();
  });

  return (
    <MyModal
      isOpen
      isCentered
      closeOnOverlayClick={false}
      showCloseButton={false}
      overflow={'hidden'}
      w={['90vw', '560px']}
      maxW={['90vw', '560px']}
      maxH={'90vh'}
      borderRadius={'10px'}
      boxShadow={'0px 4px 10px rgba(19,51,107,0.1), 0px 0px 1px rgba(19,51,107,0.1)'}
      onClose={onCloseConfigTool}
    >
      <ModalBody p={0} overflow={'hidden'}>
        <Flex maxH={'90vh'} flexDirection={'column'} overflow={'hidden'}>
          <Box px={8} pt={8} position={'relative'} flexShrink={0}>
            <Box
              color={'black'}
              fontSize={'20px'}
              lineHeight={'26px'}
              fontWeight={'500'}
              letterSpacing={'0.15px'}
            >
              {t('app:tool_param_full_config')}
            </Box>
            <Flex
              position={'absolute'}
              top={'8px'}
              right={'8px'}
              w={'36px'}
              h={'36px'}
              alignItems={'center'}
              justifyContent={'center'}
              borderRadius={'4px'}
              cursor={'pointer'}
              _hover={{ bg: 'myGray.100' }}
              onClick={onCloseConfigTool}
            >
              <MyIcon name={'common/closeLight'} w={'20px'} color={'myGray.900'} />
            </Flex>
          </Box>

          <Flex
            px={8}
            mt={6}
            flex={1}
            minH={0}
            flexDirection={'column'}
            gap={6}
            overflowY={'auto'}
            overflowX={'hidden'}
          >
            <ToolHeaderCard
              tool={editingTool}
              reset={reset}
              getValues={getValues}
              onChangeTool={setEditingTool}
            />
            <SecretConfigSection input={secretInput} control={control} configTool={editingTool} />
            {isToolSet ? (
              <ToolSetListCard tool={editingTool} />
            ) : (
              <>
                <InputConfigSection inputs={visibleConfigInputs} control={control} />
                <OutputConfigSection outputs={visibleOutputs} />
              </>
            )}
          </Flex>

          <Flex flexShrink={0} justifyContent={'flex-end'} gap={3} px={8} pt={6} pb={8}>
            <Button w={'64px'} h={'32px'} variant={'whiteBase'} onClick={onCloseConfigTool}>
              {t('common:Cancel')}
            </Button>
            <Button w={'64px'} h={'32px'} variant={'primary'} onClick={onSubmit}>
              {t('common:Confirm')}
            </Button>
          </Flex>
        </Flex>
      </ModalBody>
    </MyModal>
  );
};

export default React.memo(ConfigToolModal);
