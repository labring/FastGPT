import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Flex, Input, Spinner, Switch, Text, VStack } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import Avatar from '@fastgpt/web/components/common/Avatar';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import MySelect from '@fastgpt/web/components/common/MySelect';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import {
  EXTERNAL_DATASET_LIST_PAGE_SIZE,
  ExternalDatasetSecretMaskedValue
} from '@fastgpt/global/core/dataset/constants';
import type { ExternalDatasetConfigType } from '@fastgpt/global/core/dataset/type';
import type {
  ExternalDatasetPluginReadType,
  ExternalDatasetRemoteItemType
} from '@fastgpt/global/openapi/core/dataset/external/api';
import SecretValueInput from '@/components/common/secret/SecretValueInput';
import {
  getExternalDatasetPlugins,
  postListRemoteExternalDatasets,
  postValidateExternalDataset
} from '@/web/core/dataset/api';

type SecretFieldProp = {
  key: string;
  title: string;
  description?: string;
  placeholder?: string;
  type: string;
  enum?: string[];
  isSecret: boolean;
  required: boolean;
  defaultValue?: unknown;
};

export const buildDefaultExternalSecrets = (secretSchema: unknown): Record<string, unknown> => {
  if (!secretSchema || typeof secretSchema !== 'object') return {};
  const properties = (secretSchema as { properties?: Record<string, Record<string, unknown>> })
    .properties;
  if (!properties) return {};
  const defaults: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(properties)) {
    if (def?.default !== undefined) {
      defaults[key] = def.default;
    }
  }
  return defaults;
};

type ExternalDatasetIncompleteReason = 'required_fields' | 'remote_dataset';

/**
 * 校验外部知识库创建/编辑表单的必填项是否完整，供创建与保存按钮置灰及悬浮提示使用。
 * 编辑态保留的脱敏占位符 `******` 视为已配置；当插件声明支持 `listDatasets` 时须已选定目标远端知识库。
 */
export const getExternalDatasetIncompleteReason = ({
  config,
  secretSchema,
  supportedEvents,
  requireName = false,
  name
}: {
  config?: ExternalDatasetConfigType;
  secretSchema?: unknown;
  supportedEvents?: readonly string[];
  requireName?: boolean;
  name?: string;
}): ExternalDatasetIncompleteReason | null => {
  if (requireName && !name?.trim()) {
    return 'required_fields';
  }
  if (!config?.pluginId?.trim()) {
    return 'required_fields';
  }

  if (secretSchema && typeof secretSchema === 'object') {
    const schema = secretSchema as {
      properties?: Record<string, Record<string, unknown>>;
      required?: unknown;
    };
    const requiredKeys = Array.isArray(schema.required) ? schema.required : [];
    const properties = schema.properties ?? {};
    for (const rawKey of requiredKeys) {
      if (typeof rawKey !== 'string') continue;
      const def = properties[rawKey];
      const fieldType = typeof def?.type === 'string' ? def.type : 'string';
      const hasExplicitVal = Boolean(
        config.secrets && Object.prototype.hasOwnProperty.call(config.secrets, rawKey)
      );
      const val = hasExplicitVal ? config.secrets?.[rawKey] : def?.default;
      if (fieldType === 'boolean') {
        if (typeof val !== 'boolean') return 'required_fields';
      } else if (fieldType === 'number' || fieldType === 'integer') {
        if (typeof val !== 'number' || !Number.isFinite(val)) return 'required_fields';
      } else {
        if (typeof val !== 'string' || val.trim().length === 0) return 'required_fields';
      }
    }
  }

  const supportsListDatasets = (supportedEvents ?? []).includes('listDatasets');
  if (supportsListDatasets && !config.remoteDatasetId?.trim()) {
    return 'remote_dataset';
  }

  return null;
};

const extractSecretFields = (secretSchema: unknown, lang: string): SecretFieldProp[] => {
  if (!secretSchema || typeof secretSchema !== 'object') return [];
  const schema = secretSchema as {
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
  };
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const props = schema.properties ?? {};

  return Object.entries(props).map(([key, def]) => {
    const xI18n = def['x-i18n'] as
      | {
          title?: Record<string, string>;
          description?: Record<string, string>;
          placeholder?: Record<string, string>;
        }
      | undefined;
    const rawTitle = xI18n?.title ? parseI18nString(xI18n.title, lang) : undefined;
    const rawDesc = xI18n?.description ? parseI18nString(xI18n.description, lang) : undefined;
    const rawPlaceholder = xI18n?.placeholder
      ? parseI18nString(xI18n.placeholder, lang)
      : undefined;

    return {
      key,
      title: rawTitle || (typeof def.title === 'string' ? def.title : key),
      description: rawDesc || (typeof def.description === 'string' ? def.description : undefined),
      placeholder:
        rawPlaceholder || (typeof def.placeholder === 'string' ? def.placeholder : undefined),
      type: typeof def.type === 'string' ? def.type : 'string',
      enum: Array.isArray(def.enum) ? def.enum.map(String) : undefined,
      isSecret: def.isSecret === true,
      required: requiredSet.has(key),
      defaultValue: def.default
    };
  });
};

/**
 * 第三方只读知识库配置表单（建库弹窗与详情编辑共用）：
 * - 按插件声明的单层 `secretSchema` 渲染配置项（支持 isSecret 脱敏输入）
 * - 支持 `validate` 时展示「测试连接」按钮
 * - 支持 `listDatasets` 时提供「加载远端知识库」两步式下拉选择
 */
export type ExternalDatasetPluginMeta = Partial<ExternalDatasetPluginReadType>;

const ExternalDatasetForm = ({
  value,
  onChange,
  datasetId,
  parentId,
  lockedPluginId,
  pluginDetailOverride,
  onSelectedPluginChange,
  onSuggestName,
  onSuggestAvatar
}: {
  value?: ExternalDatasetConfigType;
  onChange: (next: ExternalDatasetConfigType) => void;
  datasetId?: string;
  parentId?: string;
  lockedPluginId?: string;
  pluginDetailOverride?: ExternalDatasetPluginMeta;
  onSelectedPluginChange?: (plugin?: ExternalDatasetPluginMeta) => void;
  onSuggestName?: (name: string) => void;
  onSuggestAvatar?: (icon: string) => void;
}) => {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const lang = i18n.language || 'zh-CN';

  const [remoteDatasets, setRemoteDatasets] = useState<ExternalDatasetRemoteItemType[]>([]);
  const [remotePage, setRemotePage] = useState(1);
  const [hasMoreRemoteDatasets, setHasMoreRemoteDatasets] = useState(false);
  const [remoteRequestPhase, setRemoteRequestPhase] = useState<
    'idle' | 'preload' | 'test' | 'loadMore'
  >('idle');
  const [fallbackClearedForDatasetId, setFallbackClearedForDatasetId] = useState<
    string | undefined
  >(undefined);
  const loadingInitialRemoteDatasets = remoteRequestPhase === 'preload';
  const testingConnection = remoteRequestPhase === 'test';
  const loadingMoreRemoteDatasets = remoteRequestPhase === 'loadMore';
  const allowSavedRemoteFallback = Boolean(datasetId) && fallbackClearedForDatasetId !== datasetId;

  // 单调递增请求序号：任一连接变更、插件切换或新请求触发时递增，迟到回调与当前序号不匹配即丢弃。
  const requestSeqRef = useRef(0);
  // 预载 effect 读取最新配置但仅在 datasetId / 插件变化时触发，避免输入过程频繁请求远端。
  const latestValueRef = useRef(value);
  useEffect(() => {
    latestValueRef.current = value;
  }, [value]);

  const { data: pluginList = [], loading: loadingPlugins } = useRequest(
    async () => {
      if (lockedPluginId && pluginDetailOverride?.secretSchema) return [];
      return getExternalDatasetPlugins();
    },
    {
      manual: false,
      refreshDeps: [lockedPluginId]
    }
  );

  const selectedPlugin = useMemo<ExternalDatasetPluginMeta | undefined>(() => {
    const targetPluginId = lockedPluginId || value?.pluginId;
    if (!targetPluginId) return undefined;
    const found = pluginList.find((item) => item.pluginId === targetPluginId);
    if (found) return found;
    if (pluginDetailOverride) return { pluginId: targetPluginId, ...pluginDetailOverride };
    return undefined;
  }, [lockedPluginId, pluginDetailOverride, pluginList, value?.pluginId]);

  useEffect(() => {
    onSelectedPluginChange?.(selectedPlugin);
  }, [onSelectedPluginChange, selectedPlugin]);

  const secretFields = useMemo(
    () => extractSecretFields(selectedPlugin?.secretSchema, lang),
    [lang, selectedPlugin?.secretSchema]
  );

  const supportedEvents = selectedPlugin?.supportedEvents ?? ['search'];
  const supportsValidate = supportedEvents.includes('validate');
  const supportsListDatasets = supportedEvents.includes('listDatasets');

  const invalidateInFlightRemoteRequests = () => {
    requestSeqRef.current += 1;
    setRemoteRequestPhase('idle');
  };

  const updateConfig = (patch: Partial<ExternalDatasetConfigType>) => {
    const pluginId = patch.pluginId ?? value?.pluginId ?? lockedPluginId ?? '';
    const nextRemoteDatasetId =
      'remoteDatasetId' in patch ? patch.remoteDatasetId : value?.remoteDatasetId;
    const nextRemoteDatasetName =
      'remoteDatasetName' in patch ? patch.remoteDatasetName : value?.remoteDatasetName;
    const nextSecrets = 'secrets' in patch ? patch.secrets : value?.secrets;

    onChange({
      pluginId,
      source: patch.source ?? value?.source ?? 'system',
      ...(nextRemoteDatasetId ? { remoteDatasetId: nextRemoteDatasetId } : {}),
      ...(nextRemoteDatasetName ? { remoteDatasetName: nextRemoteDatasetName } : {}),
      ...(nextSecrets ? { secrets: nextSecrets } : {})
    });
  };

  const handleSecretFieldChange = (fieldKey: string, fieldVal: unknown) => {
    if (value?.secrets?.[fieldKey] === fieldVal) return;

    // 连接信息真实变更：废弃所有在途列表/测试响应、清空旧远端选项与旧 remoteDatasetId，防止跨连接串台。
    invalidateInFlightRemoteRequests();
    setRemoteDatasets([]);
    setRemotePage(1);
    setHasMoreRemoteDatasets(false);
    setFallbackClearedForDatasetId(datasetId ?? '__new__');

    updateConfig({
      secrets: {
        ...(value?.secrets ?? {}),
        [fieldKey]: fieldVal
      },
      ...(supportsListDatasets ? { remoteDatasetId: undefined, remoteDatasetName: undefined } : {})
    });
  };

  const handleSelectPlugin = (plugin: ExternalDatasetPluginReadType) => {
    invalidateInFlightRemoteRequests();
    setRemoteDatasets([]);
    setRemotePage(1);
    setHasMoreRemoteDatasets(false);
    setFallbackClearedForDatasetId(datasetId ?? '__new__');
    const defaults: Record<string, unknown> = {};
    for (const f of extractSecretFields(plugin.secretSchema, lang)) {
      if (f.defaultValue !== undefined) {
        defaults[f.key] = f.defaultValue;
      }
    }
    onChange({
      pluginId: plugin.pluginId,
      source: 'system',
      secrets: defaults
    });
    if (plugin.icon) {
      onSuggestAvatar?.(plugin.icon);
    }
  };

  useEffect(() => {
    const currentValue = latestValueRef.current;
    const targetPluginId = currentValue?.pluginId || lockedPluginId;
    if (!datasetId || !supportsListDatasets || !targetPluginId) {
      return;
    }

    const seq = ++requestSeqRef.current;
    setRemoteRequestPhase('preload');

    void postListRemoteExternalDatasets({
      datasetId,
      pluginId: targetPluginId,
      source: currentValue?.source,
      secrets: currentValue?.secrets,
      input: {
        page: 1,
        pageSize: EXTERNAL_DATASET_LIST_PAGE_SIZE
      }
    })
      .then((listRes) => {
        if (seq !== requestSeqRef.current) return;
        setRemoteDatasets(listRes.datasets);
        setRemotePage(1);
        setHasMoreRemoteDatasets(Boolean(listRes.hasMore));
      })
      .catch(() => {
        // 编辑态预载失败不弹窗打断页面，保留手动输入或点击测试连接重试入口。
      })
      .finally(() => {
        if (seq === requestSeqRef.current) {
          setRemoteRequestPhase('idle');
        }
      });

    return () => {
      if (seq === requestSeqRef.current) {
        requestSeqRef.current += 1;
      }
    };
  }, [datasetId, lockedPluginId, selectedPlugin?.pluginId, supportsListDatasets]);

  const connectionScope = datasetId ? { datasetId } : parentId ? { parentId } : {};

  const runConnectionTest = async () => {
    const targetPluginId = value?.pluginId || lockedPluginId;
    if (!targetPluginId) return;

    const seq = ++requestSeqRef.current;
    setRemoteRequestPhase('test');

    const requestSource = value?.source;
    const requestRemoteDatasetId = value?.remoteDatasetId;
    const requestSecrets = value?.secrets;

    try {
      if (supportsValidate) {
        const validateRes = await postValidateExternalDataset({
          ...connectionScope,
          pluginId: targetPluginId,
          source: requestSource,
          remoteDatasetId: requestRemoteDatasetId,
          secrets: requestSecrets
        });
        if (seq !== requestSeqRef.current) return;
        if (!validateRes.ok) {
          toast({
            status: 'error',
            title: validateRes.message || t('dataset:external_dataset_validate_failed')
          });
          return;
        }
      }

      if (supportsListDatasets) {
        const listRes = await postListRemoteExternalDatasets({
          ...connectionScope,
          pluginId: targetPluginId,
          source: requestSource,
          secrets: requestSecrets,
          input: {
            page: 1,
            pageSize: EXTERNAL_DATASET_LIST_PAGE_SIZE
          }
        });
        if (seq !== requestSeqRef.current) return;
        setRemoteDatasets(listRes.datasets);
        setRemotePage(1);
        setHasMoreRemoteDatasets(Boolean(listRes.hasMore));
        if (listRes.datasets.length === 0) {
          toast({
            status: 'info',
            title: t('dataset:external_dataset_remote_empty')
          });
        } else {
          toast({
            status: 'success',
            title: t('dataset:external_dataset_connection_and_loaded', {
              count: listRes.datasets.length
            })
          });
        }
        return;
      }

      toast({
        status: 'success',
        title: t('dataset:external_dataset_validate_success')
      });
    } catch (error) {
      if (seq !== requestSeqRef.current) return;
      toast({
        status: 'error',
        title:
          error instanceof Error && error.message
            ? error.message
            : t('dataset:external_dataset_validate_failed')
      });
    } finally {
      if (seq === requestSeqRef.current) {
        setRemoteRequestPhase('idle');
      }
    }
  };

  const loadMoreRemoteDatasets = async () => {
    const targetPluginId = value?.pluginId || lockedPluginId;
    if (!targetPluginId || !supportsListDatasets || !hasMoreRemoteDatasets) return;

    const seq = ++requestSeqRef.current;
    const nextPage = remotePage + 1;
    setRemoteRequestPhase('loadMore');

    try {
      const listRes = await postListRemoteExternalDatasets({
        ...connectionScope,
        pluginId: targetPluginId,
        source: value?.source,
        secrets: value?.secrets,
        input: {
          page: nextPage,
          pageSize: EXTERNAL_DATASET_LIST_PAGE_SIZE
        }
      });
      if (seq !== requestSeqRef.current) return;
      setRemoteDatasets((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const nextItems = listRes.datasets.filter((item) => !seen.has(item.id));
        return nextItems.length > 0 ? [...prev, ...nextItems] : prev;
      });
      setRemotePage(nextPage);
      setHasMoreRemoteDatasets(Boolean(listRes.hasMore));
    } catch (error) {
      if (seq !== requestSeqRef.current) return;
      toast({
        status: 'error',
        title:
          error instanceof Error && error.message
            ? error.message
            : t('dataset:external_dataset_validate_failed')
      });
    } finally {
      if (seq === requestSeqRef.current) {
        setRemoteRequestPhase('idle');
      }
    }
  };

  const canTestConnection = supportsValidate || supportsListDatasets;
  const inlineTestFieldIndex = useMemo(() => {
    if (!canTestConnection) return -1;
    for (let i = secretFields.length - 1; i >= 0; i -= 1) {
      if (secretFields[i].type !== 'boolean') {
        return i;
      }
    }
    return -1;
  }, [canTestConnection, secretFields]);

  const renderConnectionTestButton = () => (
    <Button
      type={'button'}
      size={'sm'}
      flexShrink={0}
      h={'32px'}
      minH={'32px'}
      minW={'78px'}
      px={'12px'}
      whiteSpace={'nowrap'}
      fontSize={'12px'}
      fontWeight={500}
      letterSpacing={'0.5px'}
      variant={'whiteBase'}
      color={'myGray.600'}
      borderColor={'myGray.250'}
      borderRadius={'6px'}
      boxShadow={'0px 1px 1px rgba(19, 51, 107, 0.05), 0px 0px 0.5px rgba(19, 51, 107, 0.08)'}
      isLoading={testingConnection}
      loadingText={t('dataset:external_dataset_connection_testing')}
      onClick={() => runConnectionTest()}
    >
      {t('dataset:external_dataset_connection_test')}
    </Button>
  );

  const remoteDatasetOptions = useMemo(() => {
    const options = remoteDatasets.map((item) => ({
      value: item.id,
      label: item.name,
      description: item.description || undefined,
      searchText: `${item.name} ${item.id} ${item.description ?? ''}`
    }));

    // 仅在编辑原保存连接且尚未改绑连接信息时保留已保存 remoteDatasetId 的回显占位（兼容第 2+ 页历史库）。
    const currentId = value?.remoteDatasetId;
    if (allowSavedRemoteFallback && currentId && !options.some((opt) => opt.value === currentId)) {
      const fallbackName = value?.remoteDatasetName;
      options.unshift({
        value: currentId,
        label: fallbackName || currentId,
        description: undefined,
        searchText: `${fallbackName ?? ''} ${currentId}`.trim()
      });
    }

    return options;
  }, [allowSavedRemoteFallback, remoteDatasets, value?.remoteDatasetId, value?.remoteDatasetName]);

  const remoteSelectDisabled = remoteDatasetOptions.length === 0 && !loadingInitialRemoteDatasets;

  return (
    <VStack align={'stretch'} spacing={3} w={'100%'}>
      {!lockedPluginId && (
        <Box>
          <FormLabel required mb={2} fontSize={'sm'} color={'myGray.900'} fontWeight={500}>
            {t('dataset:external_dataset_select_plugin')}
          </FormLabel>
          {loadingPlugins ? (
            <Flex py={4} justify={'center'}>
              <Spinner size={'sm'} />
            </Flex>
          ) : pluginList.length === 0 ? (
            <Text fontSize={'xs'} color={'myGray.500'} py={2}>
              {t('dataset:external_dataset_no_plugin_tip')}
            </Text>
          ) : (
            <Flex gap={2} wrap={'wrap'}>
              {pluginList.map((plugin) => {
                const isSelected = value?.pluginId === plugin.pluginId;
                const displayName = parseI18nString(plugin.name, lang) || plugin.pluginId;
                return (
                  <Button
                    key={plugin.pluginId}
                    type={'button'}
                    variant={'unstyled'}
                    display={'inline-flex'}
                    alignItems={'center'}
                    gap={2}
                    h={'auto'}
                    minW={0}
                    px={3}
                    py={2}
                    borderRadius={'md'}
                    border={'1px solid'}
                    borderColor={isSelected ? 'primary.600' : 'myGray.200'}
                    bg={isSelected ? 'primary.50' : 'white'}
                    aria-pressed={isSelected}
                    onClick={() => handleSelectPlugin(plugin)}
                  >
                    <Avatar src={plugin.icon} w={'20px'} h={'20px'} borderRadius={'sm'} />
                    <Text fontSize={'xs'} fontWeight={500} color={'myGray.900'}>
                      {displayName}
                    </Text>
                  </Button>
                );
              })}
            </Flex>
          )}
        </Box>
      )}

      {selectedPlugin && (
        <>
          {secretFields.map((field, index) => {
            const hasExplicitVal = Boolean(
              value?.secrets && Object.prototype.hasOwnProperty.call(value.secrets, field.key)
            );
            const currentVal = hasExplicitVal
              ? (value?.secrets?.[field.key] ?? '')
              : (field.defaultValue ?? '');
            const isSavedMaskedSecret =
              Boolean(datasetId) && currentVal === ExternalDatasetSecretMaskedValue;
            const showInlineTestBtn = index === inlineTestFieldIndex;
            if (field.type === 'boolean') {
              return (
                <Flex key={field.key} align={'center'} justify={'space-between'} gap={4}>
                  <Flex align={'center'} gap={1} minW={0}>
                    <FormLabel
                      required={field.required}
                      fontSize={'sm'}
                      color={'myGray.900'}
                      fontWeight={500}
                    >
                      {field.title}
                    </FormLabel>
                    {field.description && <QuestionTip label={field.description} />}
                  </Flex>
                  <Switch
                    flexShrink={0}
                    isChecked={Boolean(currentVal)}
                    onChange={(e) => handleSecretFieldChange(field.key, e.target.checked)}
                  />
                </Flex>
              );
            }
            const inputPlaceholder = field.placeholder || field.title;
            const fieldInput =
              field.enum && field.enum.length > 0 ? (
                <MySelect
                  w={'100%'}
                  h={'32px'}
                  minH={'32px'}
                  borderRadius={'6px'}
                  bg={'myWhite.600'}
                  matchTriggerWidth
                  menuMaxH={'240px'}
                  value={String(currentVal)}
                  list={field.enum.map((opt) => ({ label: opt, value: opt }))}
                  onChange={(val) => handleSecretFieldChange(field.key, val)}
                />
              ) : field.type === 'number' || field.type === 'integer' ? (
                <Input
                  flex={1}
                  h={'32px'}
                  size={'sm'}
                  type={'number'}
                  step={'any'}
                  bg={'myWhite.600'}
                  borderRadius={'6px'}
                  placeholder={inputPlaceholder}
                  value={currentVal === '' ? '' : Number(currentVal)}
                  onChange={(e) =>
                    handleSecretFieldChange(
                      field.key,
                      e.target.value === '' ? undefined : Number(e.target.value)
                    )
                  }
                />
              ) : field.isSecret ? (
                <SecretValueInput
                  key={`${datasetId ?? 'new'}:${selectedPlugin.pluginId ?? ''}:${field.key}`}
                  h={'32px'}
                  size={'sm'}
                  bg={'myWhite.600'}
                  borderRadius={'6px'}
                  placeholder={inputPlaceholder}
                  isRequired={field.required}
                  isConfigured={isSavedMaskedSecret}
                  value={isSavedMaskedSecret ? '' : String(currentVal)}
                  onChange={(val) => handleSecretFieldChange(field.key, val)}
                />
              ) : (
                <Input
                  flex={1}
                  h={'32px'}
                  size={'sm'}
                  type={'text'}
                  bg={'myWhite.600'}
                  borderRadius={'6px'}
                  placeholder={inputPlaceholder}
                  value={String(currentVal)}
                  onChange={(e) => handleSecretFieldChange(field.key, e.target.value)}
                />
              );

            return (
              <Box key={field.key}>
                <Flex align={'center'} gap={1} mb={1}>
                  <FormLabel
                    required={field.required}
                    fontSize={'sm'}
                    color={'myGray.900'}
                    fontWeight={500}
                  >
                    {field.title}
                  </FormLabel>
                  {field.description && <QuestionTip label={field.description} />}
                </Flex>
                {showInlineTestBtn ? (
                  <Flex align={'center'} gap={'8px'} w={'100%'}>
                    <Box flex={1} minW={0}>
                      {fieldInput}
                    </Box>
                    {renderConnectionTestButton()}
                  </Flex>
                ) : (
                  fieldInput
                )}
              </Box>
            );
          })}

          {canTestConnection && inlineTestFieldIndex === -1 && (
            <Flex pt={1}>{renderConnectionTestButton()}</Flex>
          )}

          {supportsListDatasets && (
            <Box>
              <FormLabel required mb={1.5} fontSize={'sm'} color={'myGray.900'} fontWeight={500}>
                {t('dataset:external_dataset_remote_target')}
              </FormLabel>
              <MySelect
                w={'100%'}
                h={'32px'}
                minH={'32px'}
                borderRadius={'6px'}
                bg={'myWhite.600'}
                isSearch
                isDisabled={remoteSelectDisabled}
                isListLoading={loadingInitialRemoteDatasets}
                matchTriggerWidth
                menuMaxH={'240px'}
                searchPlaceholder={t('dataset:external_dataset_remote_keyword_placeholder')}
                placeholder={
                  remoteSelectDisabled
                    ? t('dataset:external_dataset_remote_test_first_placeholder')
                    : t('dataset:external_dataset_remote_select_placeholder')
                }
                value={value?.remoteDatasetId ?? ''}
                valueLabel={
                  value?.remoteDatasetId
                    ? remoteDatasets.find((d) => d.id === value.remoteDatasetId)?.name ||
                      (allowSavedRemoteFallback ? value.remoteDatasetName : undefined) ||
                      value.remoteDatasetId
                    : undefined
                }
                list={remoteDatasetOptions}
                onChange={(selectedId) => {
                  const target = remoteDatasets.find((d) => d.id === selectedId);
                  updateConfig({
                    remoteDatasetId: selectedId,
                    remoteDatasetName: target?.name
                  });
                  if (target?.name && onSuggestName) {
                    onSuggestName(target.name);
                  }
                }}
              />
              {hasMoreRemoteDatasets && (
                <Flex mt={1.5} justify={'flex-end'}>
                  <Button
                    type={'button'}
                    size={'xs'}
                    variant={'whiteBase'}
                    isLoading={loadingMoreRemoteDatasets}
                    onClick={() => void loadMoreRemoteDatasets()}
                  >
                    {t('common:request_more')}
                  </Button>
                </Flex>
              )}
            </Box>
          )}
        </>
      )}
    </VStack>
  );
};

export default ExternalDatasetForm;
