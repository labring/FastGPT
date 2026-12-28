import React, { useMemo, useState } from 'react';
import type { RenderInputProps } from '../type';
import { isObject } from '@fastgpt/global/common/workflow/editor/runtime/kernel';
import type { WorkflowNodeHandle } from '@fastgpt/global/core/workflow/editor/types';
import {
  Box,
  type BoxProps,
  Button,
  IconButton,
  Input,
  Flex,
  Grid,
  ModalFooter,
  Switch,
  Textarea,
  useDisclosure,
  ModalBody
} from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/common/MyModal';
import ModalV2 from '@fastgpt/web/components/v2/common/MyModal';
import { useForm, useWatch } from 'react-hook-form';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyImage from '@fastgpt/web/components/common/Image/MyImage';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { legacyQuotePrompts, legacyQuoteTemplate } from '@fastgpt/global/core/ai/prompt/AIChat';
import PromptEditor from '@fastgpt/web/components/common/Textarea/PromptEditor';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import MyIcon from '@fastgpt/web/components/common/Icon';
import Reference from './Reference';
import ValueTypeLabel from '../../ValueTypeLabel';
import { getWorkflowGlobalVariables } from '@/web/core/workflow/utils';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import { datasetQuoteValueDesc } from '@fastgpt/global/core/workflow/node/constant';
import {
  AiChatQuoteSettingsSchema,
  resolveAiChatQuoteRole,
  type AiChatQuoteRoleType
} from '@fastgpt/global/core/workflow/template/system/aiChat/type';
import {
  AiChatQuotePrompt,
  AiChatQuoteSettings,
  hasLegacyQuoteInputs,
  legacyQuoteKeys
} from '@fastgpt/global/core/workflow/template/system/aiChat';
import MySelect from '@fastgpt/web/components/common/MySelect';
import LightTip from '@fastgpt/web/components/common/LightTip';
import { useFieldActions } from '@/web/core/workflow/editor/react/useField';
import { useNode, useNodeActions } from '@/web/core/workflow/editor/react/useNode';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { useNodeWorkflowDocument } from '../../useWorkflowDocument';
import { useSystemStore } from '@/web/common/system/useSystemStore';

const LabelStyles: BoxProps = {
  fontSize: ['sm', 'md']
};
type ModalProps = { nodeId: string; onClose: () => void };

const EditModal = (props: ModalProps) => {
  const inputs = useNode(props.nodeId, (node) => node?.data.inputs) ?? [];
  if (hasLegacyQuoteInputs(inputs)) return <LegacyQuoteModal {...props} currentInputs={inputs} />;

  const value = inputs.find((input) => input.key === NodeInputKeyEnum.aiChatQuoteSettings)?.value;
  return <QuoteModal {...props} value={value} />;
};

const QuoteModal = ({ nodeId, onClose, value }: ModalProps & { value: unknown }) => {
  const { t } = useSafeTranslation();
  const { setValue } = useFieldActions({
    nodeId,
    fieldKey: NodeInputKeyEnum.aiChatQuoteSettings,
    kind: 'input'
  });
  const title = t('workflow:Quote_prompt_setting');
  const languages = [
    {
      label: t('workflow:quote_language_auto'),
      value: AiChatQuoteSettings.defaultValue.replyLanguage
    },
    { label: t('workflow:quote_language_zh'), value: '中文' },
    { label: t('workflow:quote_language_en'), value: '英文' }
  ];
  // 导入草稿可以缺字段或尚未通过校验。展示回退值不参与写回。
  const [reset, setReset] = useState(false);
  const raw = reset || value === undefined ? {} : value;
  const original = isObject(raw) && !Array.isArray(raw) ? raw : undefined;
  const fields = AiChatQuoteSettingsSchema.shape;
  const initialLanguage = fields.replyLanguage.safeParse(original?.replyLanguage).data;
  const initialCite = fields.showCite.safeParse(original?.showCite).data;
  const initialRules = fields.additionalRules.safeParse(original?.additionalRules);
  const [language, setLanguage] = useState(
    () => languages.find(({ value }) => value === initialLanguage)?.value ?? 'other'
  );
  const [customLanguage, setCustomLanguage] = useState(
    language === 'other' ? (initialLanguage ?? '') : ''
  );
  const [showCite, setShowCite] = useState<boolean>();
  const [additionalRules, setAdditionalRules] = useState<string>();

  const replyLanguage = language === 'other' ? customLanguage.trim() : language;
  const changes = {
    ...(replyLanguage !== initialLanguage && { replyLanguage }),
    ...(showCite !== undefined && showCite !== initialCite && { showCite }),
    ...(additionalRules !== undefined &&
      (!initialRules.success || additionalRules !== (initialRules.data ?? '')) && {
        additionalRules
      })
  };
  // 整个配置无法读取时，只有显式恢复默认并确认才能替换原值。
  if (!original) {
    return (
      <ModalV2
        title={title}
        aria-label={title}
        size="md"
        onClose={onClose}
        footer={
          <Button size="sm" onClick={() => setReset(true)}>
            {t('common:Reset')}
          </Button>
        }
      >
        <Box role="alert" color="red.600">
          {t('workflow:quote_settings_invalid', { inputName: title })}
        </Box>
      </ModalV2>
    );
  }

  const settings = { ...original, ...changes };
  const validation = AiChatQuoteSettingsSchema.safeParse(settings);
  const invalid = (key: keyof typeof fields) =>
    validation.error?.issues.some(({ path }) => path[0] === key);
  const onSubmit = () => {
    if (!validation.success) return;
    if (reset || Object.keys(changes).length) setValue(settings);
    onClose();
  };
  return (
    <ModalV2
      title={title}
      aria-label={title}
      size="md"
      onClose={onClose}
      footer={
        <>
          <Button size="sm" minW={16} fontSize="mini" variant="whiteBase" onClick={onClose}>
            {t('common:Cancel')}
          </Button>
          <Button
            size="sm"
            minW={16}
            fontSize="mini"
            isDisabled={!validation.success}
            onClick={onSubmit}
          >
            {t('common:Confirm')}
          </Button>
        </>
      }
    >
      <Flex wrap="wrap" align="center" rowGap={2}>
        <FormLabel w="180px">{t('workflow:quote_reply_language')}</FormLabel>
        <Grid flex="1 1 280px" minW={0} autoFlow="column" autoColumns="minmax(0, 1fr)" gap={2.5}>
          <MySelect<string>
            aria-label={t('workflow:quote_reply_language')}
            size="sm"
            fontSize="mini"
            color={
              language === AiChatQuoteSettings.defaultValue.replyLanguage
                ? 'myGray.500'
                : 'myGray.900'
            }
            value={language}
            list={[...languages, { label: t('workflow:quote_language_other'), value: 'other' }]}
            onChange={setLanguage}
          />
          {language === 'other' && (
            <Input
              minW={0}
              size="sm"
              fontSize="mini"
              aria-label={t('workflow:quote_language_other')}
              placeholder={t('workflow:quote_language_placeholder')}
              value={customLanguage}
              isRequired
              isInvalid={invalid('replyLanguage')}
              onChange={(event) => setCustomLanguage(event.target.value)}
            />
          )}
        </Grid>
      </Flex>
      <Flex align="center" justify="space-between" my={4} minH={8}>
        <Flex align="center" gap={1}>
          <FormLabel>{t('workflow:quote_show_cite')}</FormLabel>
          <MyTooltip
            shouldWrapChildren={false}
            placement="bottom"
            offset={[92, 12]}
            w="420px"
            maxW="calc(100vw - 24px)"
            p={4}
            boxShadow="3.5"
            letterSpacing="0.5px"
            label={
              <>
                <Flex align="center" gap={3} mb={2.5} fontSize="mini" lineHeight="16px">
                  <Flex
                    align="center"
                    justify="center"
                    boxSize={9}
                    flexShrink={0}
                    bg="#EDF7FF"
                    borderRadius="md"
                  >
                    <MyIcon name="common/link" w={5} color="primary.600" />
                  </Flex>
                  <Box>
                    <Box fontWeight="medium" color="myGray.900" mb={0.5}>
                      {t('workflow:quote_show_cite')}
                    </Box>
                    <Box color="myGray.700">{t('workflow:quote_show_cite_tip')}</Box>
                  </Box>
                </Flex>
                <MyImage src="/imgs/workflow/quoteCite.svg" alt="" />
              </>
            }
          >
            <IconButton
              aria-label={t('workflow:quote_show_cite_tip')}
              variant="unstyled"
              minW={4}
              minH={4}
              h={4}
              p={0}
              icon={<MyIcon name="help" w={4} color="myGray.500" />}
            />
          </MyTooltip>
        </Flex>
        <Switch
          aria-label={t('workflow:quote_show_cite')}
          sx={{ '--switch-track-width': '32px', '.chakra-switch__track': { p: '1px' } }}
          isInvalid={invalid('showCite')}
          isChecked={showCite ?? initialCite ?? AiChatQuoteSettings.defaultValue.showCite}
          onChange={(event) => setShowCite(event.target.checked)}
        />
      </Flex>
      <FormLabel mb={2}>{t('workflow:quote_additional_rules')}</FormLabel>
      <Textarea
        aria-label={t('workflow:quote_additional_rules')}
        placeholder={t('workflow:quote_additional_rules_placeholder')}
        minH="108px"
        lineHeight="20px"
        isInvalid={invalid('additionalRules')}
        value={additionalRules ?? initialRules.data ?? ''}
        onChange={(event) => setAdditionalRules(event.target.value)}
      />
      {!validation.success && (
        <Box role="alert" color="red.600" mt={2} fontSize="sm">
          {t('workflow:quote_settings_invalid', {
            inputName: [
              invalid('replyLanguage') && t('workflow:quote_reply_language'),
              invalid('showCite') && t('workflow:quote_show_cite'),
              invalid('additionalRules') && t('workflow:quote_additional_rules')
            ]
              .filter(Boolean)
              .join(' / ')
          })}
        </Box>
      )}
    </ModalV2>
  );
};

/** @deprecated 旧节点保留角色、自定义内容模板和提示词。 */
const LegacyQuoteModal = ({
  nodeId,
  onClose,
  currentInputs
}: ModalProps & { currentInputs: WorkflowNodeHandle['data']['inputs'] }) => {
  const { t } = useSafeTranslation();
  const datasetSynonymEnabled = useSystemStore(
    (state) => state.feConfigs?.datasetSynonymEnabled === true
  );
  const nodeActions = useNodeActions(nodeId);
  const { workflow } = useNodeWorkflowDocument({ nodeId });

  const [quoteTemplateInput, quotePromptInput, quoteRoleInput] = legacyQuoteKeys.map((key) =>
    currentInputs.find((input) => input.key === key)
  );
  const {
    control,
    setValue,
    handleSubmit,
    formState: { defaultValues }
  } = useForm({
    defaultValues: {
      quoteTemplate: typeof quoteTemplateInput?.value === 'string' ? quoteTemplateInput.value : '',
      quotePrompt: typeof quotePromptInput?.value === 'string' ? quotePromptInput.value : '',
      aiChatQuoteRole: resolveAiChatQuoteRole(quoteRoleInput?.value)
    }
  });
  const [aiChatQuoteTemplate, aiChatQuotePrompt, aiChatQuoteRole] = useWatch({
    control,
    name: legacyQuoteKeys
  });

  const variables = useMemoEnhance(() => {
    if (!workflow) return [];
    const globalVariables = getWorkflowGlobalVariables({
      chatConfig: workflow.chatConfig as AppChatConfigType
    });

    return globalVariables.map((item) => ({
      ...item,
      label: t(item.label)
    }));
  }, [t, workflow]);

  const quoteTemplateVariables = useMemo(
    () => [
      {
        key: 'id',
        label: 'id',
        icon: 'core/app/simpleMode/variable'
      },
      {
        key: 'source',
        label: t('common:core.dataset.search.Source name'),
        icon: 'core/app/simpleMode/variable'
      },
      {
        key: 'sourceId',
        label: t('common:core.dataset.search.Source id'),
        icon: 'core/app/simpleMode/variable'
      },
      {
        key: 'q',
        label: 'q',
        icon: 'core/app/simpleMode/variable'
      },
      {
        key: 'a',
        label: 'a',
        icon: 'core/app/simpleMode/variable'
      },
      {
        key: 'updateTime',
        label: t('app:source_updateTime'),
        icon: 'core/app/simpleMode/variable'
      },
      {
        key: 'index',
        label: t('common:core.dataset.search.Quote index'),
        icon: 'core/app/simpleMode/variable'
      },
      // 自定义引用模板通过这个变量插入同义词映射，跟随站点能力开关。
      ...(datasetSynonymEnabled
        ? [
            {
              key: 'synonymMappings',
              label: 'synonymMappings',
              icon: 'core/app/simpleMode/variable'
            }
          ]
        : []),
      ...variables
    ],
    [datasetSynonymEnabled, t, variables]
  );
  const quotePromptVariables = useMemo(
    () => [
      {
        key: 'quote',
        label: t('common:core.app.Quote templates'),
        icon: 'core/app/simpleMode/variable'
      },
      ...(aiChatQuoteRole === 'user'
        ? [
            {
              key: 'question',
              label: t('common:core.module.input.label.user question'),
              icon: 'core/app/simpleMode/variable'
            }
          ]
        : []),
      ...variables
    ],
    [t, variables, aiChatQuoteRole]
  );

  const onSubmit = handleSubmit((data) => {
    const changes = new Map<string, string>();
    for (const key of legacyQuoteKeys) {
      const value = data[key];
      if (value !== undefined && value !== defaultValues?.[key]) changes.set(key, value);
    }
    // 只提交有改动的旧字段，保留未编辑的原值。
    if (changes.size) {
      nodeActions?.updateNode((current) => {
        const inputs = current.inputs.map((input) =>
          changes.has(input.key) ? { ...input, value: changes.get(input.key) } : input
        );
        // 只有内容模板的旧节点在手动编辑提示词后才补写该字段。
        if (
          changes.has(AiChatQuotePrompt.key) &&
          !inputs.some((input) => input.key === AiChatQuotePrompt.key)
        ) {
          inputs.push({ ...AiChatQuotePrompt, value: data.quotePrompt });
        }
        return { inputs };
      });
    }
    onClose();
  });

  const promptHint = t('workflow:quote_prompt_tip', {
    default: legacyQuotePrompts[aiChatQuoteRole]
  });
  const switchToNewSettings = () => {
    // 一次替换整组输入，EditModal 会随节点更新切换到新版弹窗。
    const quoteKeys: readonly string[] = [...legacyQuoteKeys, AiChatQuoteSettings.key];
    nodeActions?.updateNode(({ inputs }) => ({
      inputs: [
        ...inputs.filter(({ key }) => !quoteKeys.includes(key)),
        { ...AiChatQuoteSettings, value: { ...AiChatQuoteSettings.defaultValue } }
      ]
    }));
  };

  return (
    <MyModal
      isOpen
      iconSrc={'modal/edit'}
      title={t('workflow:Quote_prompt_setting')}
      w={'100%'}
      maxH={'90vh'}
      onClose={onClose}
      maxW={['90vw', '700px']}
      isCentered
    >
      <ModalBody overflow="auto">
        <LightTip
          as="button"
          color="adora.600"
          bgColor="adora.50"
          w="full"
          mb={4}
          textAlign="start"
          cursor="pointer"
          text={
            <>
              {t('workflow:quote_deprecated')}
              <Box as="span" ms={1} textDecoration="underline" textUnderlineOffset="3px">
                {t('workflow:quote_switch_to_new')}
              </Box>
            </>
          }
          _focusVisible={{ outline: '2px solid currentColor', outlineOffset: '2px' }}
          onClick={switchToNewSettings}
        />
        {quoteRoleInput && (
          <Flex {...LabelStyles} alignItems={'center'} flexWrap={'wrap'} gap={2} mb={4}>
            <FormLabel>{t('workflow:dataset_quote_role')}</FormLabel>
            <QuestionTip label={t('workflow:dataset_quote_role_tip')} />
            <MySelect<AiChatQuoteRoleType>
              aria-label={t('workflow:dataset_quote_role')}
              value={aiChatQuoteRole}
              list={[
                {
                  label: 'User',
                  value: 'user',
                  description: t('workflow:dataset_quote_role_user_option_desc')
                },
                {
                  label: 'System',
                  value: 'system',
                  description: t('workflow:dataset_quote_role_system_option_desc')
                }
              ]}
              onChange={(e) => {
                setValue('aiChatQuoteRole', e);
              }}
            />
            <Box order={[1, 0]} minW={0}>
              {aiChatQuoteRole === 'user' ? (
                <LightTip text={t('workflow:quote_role_user_tip')} />
              ) : (
                <LightTip text={t('workflow:quote_role_system_tip')} />
              )}
            </Box>
          </Flex>
        )}
        {quoteTemplateInput && (
          <Box mb={4}>
            <Flex {...LabelStyles} mb={1} alignItems={'center'} flexWrap={'wrap'} gap={2}>
              <FormLabel>{t('common:core.app.Quote templates')}</FormLabel>
              <QuestionTip
                ml={1}
                label={t('workflow:quote_content_tip', {
                  default: legacyQuoteTemplate
                })}
              />
            </Flex>

            <PromptEditor
              variables={quoteTemplateVariables}
              minH={160}
              title={t('common:core.app.Quote templates')}
              placeholder={t('workflow:quote_content_placeholder')}
              value={aiChatQuoteTemplate}
              onChange={(e) => {
                setValue('quoteTemplate', e);
              }}
            />
          </Box>
        )}
        {(quotePromptInput || quoteTemplateInput) && (
          <Box mt={4}>
            <Flex {...LabelStyles} mb={1} alignItems={'center'} flexWrap="wrap">
              <FormLabel>{t('common:core.app.Quote prompt')}</FormLabel>
              <QuestionTip ml={1} maxW={600} label={promptHint} />
              <Box order={[1, 0]} ml={[0, 4]} mt={[2, 0]}>
                <LightTip text={t('workflow:quote_cite_tip')} />
              </Box>
            </Flex>
            <PromptEditor
              variables={quotePromptVariables}
              title={t('common:core.app.Quote prompt')}
              minH={300}
              placeholder={promptHint}
              value={aiChatQuotePrompt}
              onChange={(e) => {
                setValue('quotePrompt', e);
              }}
            />
          </Box>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant={'whiteBase'} mr={2} onClick={onClose}>
          {t('common:Close')}
        </Button>
        <Button onClick={onSubmit}>{t('common:Confirm')}</Button>
      </ModalFooter>
    </MyModal>
  );
};

const SettingQuotePrompt = (props: RenderInputProps) => {
  const { t } = useSafeTranslation();
  const { isOpen, onOpen, onClose } = useDisclosure();

  const Render = useMemo(() => {
    return (
      <>
        <Flex className="nodrag" cursor={'default'} alignItems={'center'} position={'relative'}>
          <FormLabel position={'relative'} color={'myGray.600'} fontWeight={'medium'}>
            {t('common:core.module.Dataset quote.label')}
          </FormLabel>
          <ValueTypeLabel
            valueType={WorkflowIOValueTypeEnum.datasetQuote}
            valueDesc={datasetQuoteValueDesc}
          />

          <MyTooltip label={t('common:core.module.Setting quote prompt')}>
            <IconButton
              aria-label={t('common:core.module.Setting quote prompt')}
              variant="unstyled"
              size="xs"
              icon={<MyIcon name="common/settingLight" w="14px" />}
              onClick={onOpen}
            />
          </MyTooltip>
        </Flex>
        <Box mt={3}>
          <Reference {...props} />
        </Box>

        {isOpen && <EditModal nodeId={props.nodeId} onClose={onClose} />}
      </>
    );
  }, [isOpen, onClose, onOpen, props, t]);

  return Render;
};

export default React.memo(SettingQuotePrompt);
