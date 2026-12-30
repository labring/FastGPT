import { getModelQuoteTokenLimit } from '@/web/core/ai/model/selection';
import {
  Box,
  Button,
  Flex,
  Grid,
  HStack,
  Switch,
  useDisclosure,
  type BoxProps
} from '@chakra-ui/react';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  AppFormEditFormType,
  SelectedToolItemType
} from '@fastgpt/global/core/app/formEdit/type';
import { mergeAiSettingsFromModal } from '@fastgpt/global/core/app/formEdit/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import React, { useCallback, useMemo, useState, useTransition } from 'react';
import OptimizerPopover from '@/components/common/PromptEditor/OptimizerPopover';
import VariableTip from '@/components/common/Textarea/MyTextarea/VariableTip';
import SettingLLMModel from '@/components/core/ai/SettingLLMModel';
import DatasetCard from '@/components/core/app/DatasetCard';
import { useWelcomeTextFoldState } from '@/components/core/app/useAppEditorUIState';
import VariableEdit from '@/components/core/app/VariableEdit';
import SearchParamsTip from '@/components/core/dataset/SearchParamsTip';
import { AppContext } from '@/pageComponents/app/detail/context';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useModelDetail } from '@/web/core/ai/model/useModelDetail';
import { TTSTypeEnum } from '@/web/core/app/constants';
import { useUserStore } from '@/web/support/user/useUserStore';
import { SmallAddIcon } from '@chakra-ui/icons';
import { SANDBOX_ICON } from '@fastgpt/global/core/ai/sandbox/tools';
import { hasMultipleDatasetEmbeddingModels } from '@fastgpt/global/core/dataset/search/utils';
import { isSingleExternalDatasetOnly } from '@/web/core/dataset/search';
import { removeSelectedTool, upsertSelectedTool } from '../ChatAgent/utils';
import MyIcon from '@fastgpt/web/components/common/Icon';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import PromptEditor from '@fastgpt/web/components/common/Textarea/PromptEditor';
import dynamic from 'next/dynamic';
import { useContextSelector } from 'use-context-selector';
import SandboxConfigButton from '../../components/SandboxConfigButton';
import ToolSelect from '../FormComponent/ToolSelector/ToolSelect';
import { useAppDatasetTagFilter } from '../FormComponent/useAppDatasetTagFilter';
import { useInitializeQueryExtensionModel } from '../FormComponent/useInitializeQueryExtensionModel';

const DatasetSelectModal = dynamic(() => import('@/components/core/app/DatasetSelectModal'));
const DatasetParamsModal = dynamic(() => import('@/components/core/app/DatasetParamsModal'));
const ConfigToolModal = dynamic(() => import('../component/ConfigToolModal'));
const TTSSelect = dynamic(() => import('@/components/core/app/TTSSelect'));
const QGConfig = dynamic(() => import('@/components/core/app/QGConfig'));
const WhisperConfig = dynamic(() => import('@/components/core/app/WhisperConfig'));
const InputGuideConfig = dynamic(() => import('@/components/core/app/InputGuideConfig'));
const WelcomeTextConfig = dynamic(() => import('@/components/core/app/WelcomeTextConfig'));
const WelcomeQuestionsConfig = dynamic(
  () => import('@/components/core/app/WelcomeQuestionsConfig')
);
const FileSelectConfig = dynamic(() => import('@/components/core/app/FileSelect'));

const BoxStyles: BoxProps = {
  px: [4, 6],
  py: '16px',
  borderBottomWidth: '1px',
  borderBottomColor: 'borderColor.low'
};
const LabelStyles: BoxProps = {
  w: ['60px', '100px'],
  whiteSpace: 'nowrap',
  flexShrink: 0,
  fontSize: 'sm',
  color: 'myGray.900'
};

const EditForm = ({
  appForm,
  setAppForm
}: {
  appForm: AppFormEditFormType;
  setAppForm: React.Dispatch<React.SetStateAction<AppFormEditFormType>>;
}) => {
  const { t } = useSafeTranslation();
  const { feConfigs } = useSystemStore();
  const showSandbox = feConfigs.show_agent_sandbox;
  const { teamPlanStatus } = useUserStore();
  const enableSandbox = !teamPlanStatus?.standard || !!teamPlanStatus?.standard?.enableSandbox;
  const { appDetail } = useContextSelector(AppContext, (v) => v);
  const selectDatasets = useMemo(() => appForm?.dataset?.datasets, [appForm]);
  const { datasetIds, formatVariables, tagFilterReferenceList } = useAppDatasetTagFilter({
    appForm,
    setAppForm
  });
  const [, startTst] = useTransition();
  const isAgentSandboxEnabled = !!appForm.aiSettings.useAgentSandbox;
  const [configTool, setConfigTool] = useState<SelectedToolItemType>();
  const { isWelcomeTextFolded, toggleWelcomeTextFold } = useWelcomeTextFoldState(appDetail._id);

  const {
    isOpen: isOpenDatasetSelect,
    onOpen: onOpenDatasetSelect,
    onClose: onCloseDatasetSelect
  } = useDisclosure();
  const {
    isOpen: isOpenDatasetParams,
    onOpen: onOpenDatasetParams,
    onClose: onCloseDatasetParams
  } = useDisclosure();

  const { model: configuredModel } = useModelDetail({
    ...appForm.aiSettings,
    modelType: ModelTypeEnum.llm
  });
  const selectedModel = configuredModel;
  const tokenLimit = useMemo(() => {
    return getModelQuoteTokenLimit(configuredModel);
  }, [configuredModel]);

  const updateWelcomeText = useCallback(
    (value: string) => {
      setAppForm((state) => ({
        ...state,
        chatConfig: {
          ...state.chatConfig,
          welcomeText: value,
          welcomeConfig: {
            ...state.chatConfig.welcomeConfig,
            welcomeText: value
          }
        }
      }));
    },
    [setAppForm]
  );

  const updateWelcomeQuestions = useCallback(
    (value: string[]) => {
      setAppForm((state) => ({
        ...state,
        chatConfig: {
          ...state.chatConfig,
          welcomeConfig: {
            ...state.chatConfig.welcomeConfig,
            welcomeQuestions: value
          }
        }
      }));
    },
    [setAppForm]
  );

  useInitializeQueryExtensionModel({ appId: appDetail._id, appForm, setAppForm });

  const OptimizerPopverComponent = useCallback(
    ({ iconButtonStyle }: { iconButtonStyle: Record<string, any> }) => {
      return (
        <OptimizerPopover
          iconButtonStyle={iconButtonStyle}
          defaultPrompt={appForm.aiSettings.systemPrompt}
          onChangeText={(e) => {
            setAppForm((state) => ({
              ...state,
              aiSettings: {
                ...state.aiSettings,
                systemPrompt: e
              }
            }));
          }}
        />
      );
    },
    [appForm.aiSettings.systemPrompt, setAppForm]
  );

  return (
    <>
      <Box>
        {/* ai */}
        <Box {...BoxStyles}>
          <Flex alignItems={'center'}>
            <MyIcon name={'core/app/simpleMode/ai'} w={'20px'} />
            <FormLabel ml={2} flex={1}>
              {t('app:ai_settings')}
            </FormLabel>
          </Flex>
          <Flex alignItems={'center'} mt={5}>
            <Box {...LabelStyles}>{t('common:core.ai.Model')}</Box>
            <Box flex={'1 1 0'} minW={0}>
              <SettingLLMModel
                appId={appDetail._id}
                bg="myGray.50"
                defaultData={{
                  modelId:
                    appForm.aiSettings.modelId !== undefined
                      ? appForm.aiSettings.modelId
                      : appForm.aiSettings.model || undefined,
                  temperature: appForm.aiSettings.temperature,
                  maxToken: appForm.aiSettings.maxToken,
                  maxHistories: appForm.aiSettings.maxHistories,
                  aiChatReasoning: appForm.aiSettings.aiChatReasoning ?? true,
                  aiChatReasoningEffort: appForm.aiSettings.aiChatReasoningEffort,
                  aiChatTopP: appForm.aiSettings.aiChatTopP,
                  aiChatStopSign: appForm.aiSettings.aiChatStopSign,
                  aiChatResponseFormat: appForm.aiSettings.aiChatResponseFormat,
                  aiChatJsonSchema: appForm.aiSettings.aiChatJsonSchema
                }}
                showMultimodalConfig={false}
                onChange={({ modelId, maxHistories = 6, ...data }) => {
                  setAppForm((state) => ({
                    ...state,
                    aiSettings: mergeAiSettingsFromModal(state.aiSettings, {
                      ...data,
                      modelId,
                      model: undefined,
                      maxHistories
                    })
                  }));
                }}
              />
            </Box>
          </Flex>

          <Box mt={4}>
            <HStack {...LabelStyles} w={'100%'}>
              <Box>{t('common:core.ai.Prompt')}</Box>
              <QuestionTip label={t('common:core.app.tip.systemPromptTip')} />

              <Box flex={1} />
              <VariableTip color={'myGray.500'} />
            </HStack>
            <Box mt={1}>
              <PromptEditor
                minH={150}
                value={appForm.aiSettings.systemPrompt}
                bg={'myGray.50'}
                onChange={(text) => {
                  startTst(() => {
                    setAppForm((state) => ({
                      ...state,
                      aiSettings: {
                        ...state.aiSettings,
                        systemPrompt: text
                      }
                    }));
                  });
                }}
                variableLabels={formatVariables}
                variables={formatVariables}
                placeholder={t('common:core.app.tip.systemPromptTip')}
                title={t('common:core.ai.Prompt')}
                ExtensionPopover={[OptimizerPopverComponent]}
                isRichText={true}
              />
            </Box>
          </Box>
        </Box>

        {/* Use Computer */}
        <Box {...BoxStyles}>
          <Flex alignItems={'center'}>
            <Flex alignItems={'center'} flex={1}>
              <MyIcon name={SANDBOX_ICON} w={'20px'} />
              <FormLabel ml={2}>{t('app:use_agent_sandbox')}</FormLabel>
              <QuestionTip ml={1} label={t('app:use_computer_desc')} />
            </Flex>
            <SandboxConfigButton
              showSandbox={!!showSandbox}
              enableSandbox={enableSandbox}
              isEnabled={isAgentSandboxEnabled}
              entrypoint={appForm.aiSettings.sandboxEntrypoint}
              onChangeSandbox={(checked) => {
                if (checked && (!showSandbox || !enableSandbox)) return;

                setAppForm((state) => ({
                  ...state,
                  aiSettings: {
                    ...state.aiSettings,
                    useAgentSandbox: checked
                  }
                }));
              }}
              onChangeEntrypoint={(value) => {
                setAppForm((state) => ({
                  ...state,
                  aiSettings: {
                    ...state.aiSettings,
                    sandboxEntrypoint: value
                  }
                }));
              }}
            />
          </Flex>
        </Box>

        {/* tool choice */}
        <Box {...BoxStyles}>
          <ToolSelect
            selectedModel={selectedModel}
            selectedTools={appForm.selectedTools}
            fileSelectConfig={appForm.chatConfig.fileSelectConfig}
            onAddTool={(e) => {
              setAppForm((state) => ({
                ...state,
                selectedTools: upsertSelectedTool(state.selectedTools || [], e)
              }));
            }}
            onConfigTool={setConfigTool}
            onRemoveTool={(id, source) => {
              setAppForm((state) => ({
                ...state,
                selectedTools: removeSelectedTool(state.selectedTools || [], { id, source })
              }));
            }}
          />
        </Box>

        {/* dataset */}
        <Box {...BoxStyles}>
          <Flex alignItems={'center'}>
            <Flex alignItems={'center'} flex={1}>
              <MyIcon name={'core/app/simpleMode/dataset'} w={'20px'} />
              <FormLabel ml={2}>{t('app:dataset')}</FormLabel>
            </Flex>
            {feConfigs?.isPlus && (
              <Flex alignItems={'center'} mr={2}>
                <Box fontSize={'sm'} color={'myGray.600'} whiteSpace={'nowrap'}>
                  {t('workflow:auth_tmb_id')}
                </Box>
                <QuestionTip ml={1} label={t('workflow:auth_tmb_id_tip')} />
                <Switch
                  ml={2}
                  size={'sm'}
                  isChecked={!!appForm.dataset.authTmbId}
                  onChange={(e) => {
                    setAppForm((state) => ({
                      ...state,
                      dataset: {
                        ...state.dataset,
                        authTmbId: e.target.checked
                      }
                    }));
                  }}
                />
              </Flex>
            )}
            {!isSingleExternalDatasetOnly(selectDatasets) && (
              <Button
                variant={'transparentBase'}
                leftIcon={<MyIcon name={'edit'} w={'14px'} />}
                iconSpacing={1}
                size={'sm'}
                fontSize={'sm'}
                onClick={onOpenDatasetParams}
              >
                {t('common:Params')}
              </Button>
            )}
            <Button
              mr={'-5px'}
              variant={'transparentBase'}
              leftIcon={<SmallAddIcon />}
              iconSpacing={1}
              size={'sm'}
              fontSize={'sm'}
              onClick={onOpenDatasetSelect}
            >
              {t('common:Choose')}
            </Button>
          </Flex>
          {selectDatasets.length > 0 && !isSingleExternalDatasetOnly(selectDatasets) && (
            <Box my={3}>
              <SearchParamsTip
                searchMode={appForm.dataset.searchMode}
                similarity={appForm.dataset.similarity}
                limit={appForm.dataset.limit}
                usingReRank={appForm.dataset.usingReRank}
                hasMultiEmbeddingModels={hasMultipleDatasetEmbeddingModels(selectDatasets)}
                hasExternalDataset={selectDatasets.some(
                  (d) => d.type === DatasetTypeEnum.externalDataset
                )}
                usingExtensionQuery={appForm.dataset.datasetSearchUsingExtensionQuery}
                queryExtensionModel={
                  appForm.dataset.datasetSearchExtensionModelId ||
                  appForm.dataset.datasetSearchExtensionModel
                }
                showTagFilter={!!feConfigs?.isPlus}
                collectionFilterMatch={appForm.dataset.collectionFilterMatch}
              />
            </Box>
          )}
          <Grid gridTemplateColumns={'repeat(2, minmax(0, 1fr))'} gridGap={[2, 4]}>
            {selectDatasets.map((dataset) => (
              <DatasetCard
                key={dataset.datasetId}
                dataset={dataset}
                onDelete={(datasetId) => {
                  setAppForm((state) => ({
                    ...state,
                    dataset: {
                      ...state.dataset,
                      datasets:
                        state.dataset.datasets?.filter((pre) => pre.datasetId !== datasetId) || []
                    }
                  }));
                }}
              />
            ))}
          </Grid>
        </Box>

        {/* File select */}
        <Box {...BoxStyles}>
          <FileSelectConfig
            value={appForm.chatConfig.fileSelectConfig}
            onChange={(e) => {
              setAppForm((state) => ({
                ...state,
                chatConfig: {
                  ...state.chatConfig,
                  fileSelectConfig: e
                }
              }));
            }}
          />
        </Box>

        {/* variable */}
        <Box {...BoxStyles}>
          <VariableEdit
            variables={appForm.chatConfig.variables}
            onChange={(e) => {
              setAppForm((state) => ({
                ...state,
                chatConfig: {
                  ...state.chatConfig,
                  variables: e
                }
              }));
            }}
          />
        </Box>

        {/* welcome */}
        <Box {...BoxStyles}>
          <WelcomeTextConfig
            value={appForm.chatConfig.welcomeText}
            isFolded={isWelcomeTextFolded}
            onToggleFold={toggleWelcomeTextFold}
            onChange={(e) => {
              updateWelcomeText(e.target.value);
            }}
          />
          {!isWelcomeTextFolded && (
            <Box mt={3}>
              <WelcomeQuestionsConfig
                value={appForm.chatConfig.welcomeConfig?.welcomeQuestions}
                onChange={updateWelcomeQuestions}
              />
            </Box>
          )}
        </Box>

        {/* tts */}
        <Box {...BoxStyles}>
          <TTSSelect
            value={appForm.chatConfig.ttsConfig}
            onChange={(e) => {
              setAppForm((state) => ({
                ...state,
                chatConfig: {
                  ...state.chatConfig,
                  ttsConfig: e
                }
              }));
            }}
          />
        </Box>

        {/* whisper */}
        <Box {...BoxStyles}>
          <WhisperConfig
            isOpenAudio={appForm.chatConfig.ttsConfig?.type !== TTSTypeEnum.none}
            value={appForm.chatConfig.whisperConfig}
            onChange={(e) => {
              setAppForm((state) => ({
                ...state,
                chatConfig: {
                  ...state.chatConfig,
                  whisperConfig: e
                }
              }));
            }}
          />
        </Box>

        {/* question guide */}
        <Box {...BoxStyles}>
          <QGConfig
            appId={appDetail._id}
            value={appForm.chatConfig.questionGuide}
            onChange={(e) => {
              setAppForm((state) => ({
                ...state,
                chatConfig: {
                  ...state.chatConfig,
                  questionGuide: e
                }
              }));
            }}
          />
        </Box>

        {/* question tips */}
        <Box {...BoxStyles}>
          <InputGuideConfig
            appId={appDetail._id}
            value={appForm.chatConfig.chatInputGuide}
            onChange={(e) => {
              setAppForm((state) => ({
                ...state,
                chatConfig: {
                  ...state.chatConfig,
                  chatInputGuide: e
                }
              }));
            }}
          />
        </Box>
      </Box>

      {configTool && (
        <ConfigToolModal
          configTool={configTool}
          onCloseConfigTool={() => setConfigTool(undefined)}
          onAddTool={(tool) => {
            setAppForm((state) => ({
              ...state,
              selectedTools: upsertSelectedTool(state.selectedTools || [], tool)
            }));
          }}
        />
      )}
      {isOpenDatasetSelect && (
        <DatasetSelectModal
          defaultSelectedDatasets={selectDatasets.map((item) => ({
            datasetId: item.datasetId,
            name: item.name,
            avatar: item.avatar,
            type: item.type,
            vectorModel: item.vectorModel,
            error: item.error
          }))}
          searchMode={appForm.dataset.searchMode}
          usingReRank={appForm.dataset.usingReRank}
          onClose={onCloseDatasetSelect}
          onChange={(e) => {
            setAppForm((state) => ({
              ...state,
              dataset: {
                ...state.dataset,
                datasets: e
              }
            }));
          }}
        />
      )}
      {isOpenDatasetParams && !isSingleExternalDatasetOnly(selectDatasets) && (
        <DatasetParamsModal
          {...appForm.dataset}
          appId={appDetail._id}
          maxTokens={tokenLimit}
          showTagFilter={!!feConfigs?.isPlus}
          datasetIds={datasetIds}
          hasMultiEmbeddingModels={hasMultipleDatasetEmbeddingModels(selectDatasets)}
          hasExternalDataset={selectDatasets.some(
            (d) => d.type === DatasetTypeEnum.externalDataset
          )}
          tagFilterReferenceList={tagFilterReferenceList}
          onClose={onCloseDatasetParams}
          onSuccess={(e) => {
            setAppForm((state) => ({
              ...state,
              dataset: {
                ...state.dataset,
                ...e
              }
            }));
          }}
        />
      )}
    </>
  );
};

export default React.memo(EditForm);
