import React, { useMemo, useState } from 'react';
import {
  Alert,
  AlertIcon,
  Box,
  Button,
  Flex,
  HStack,
  Input,
  Spinner,
  Switch,
  Text,
  VStack
} from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import Avatar from '@fastgpt/web/components/common/Avatar';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import MySelect from '@fastgpt/web/components/common/MySelect';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import type { ExternalDatasetConfigType } from '@fastgpt/global/core/dataset/type';
import type {
  ExternalDatasetDetailType,
  ExternalDatasetRemoteItemType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import {
  getExternalDatasetPlugins,
  postListRemoteExternalDatasets,
  postValidateExternalDataset
} from '@/web/core/dataset/api';

type SecretFieldProp = {
  key: string;
  title: string;
  description?: string;
  type: string;
  enum?: string[];
  isSecret: boolean;
  required: boolean;
  defaultValue?: unknown;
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
      | { title?: Record<string, string>; description?: Record<string, string> }
      | undefined;
    const rawTitle = xI18n?.title ? parseI18nString(xI18n.title as any, lang) : undefined;
    const rawDesc = xI18n?.description
      ? parseI18nString(xI18n.description as any, lang)
      : undefined;

    return {
      key,
      title: rawTitle || (typeof def.title === 'string' ? def.title : key),
      description: rawDesc || (typeof def.description === 'string' ? def.description : undefined),
      type: typeof def.type === 'string' ? def.type : 'string',
      enum: Array.isArray(def.enum) ? def.enum.map(String) : undefined,
      isSecret: def.isSecret === true,
      required: requiredSet.has(key) && def.default === undefined,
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
const ExternalDatasetForm = ({
  value,
  onChange,
  datasetId,
  lockedPluginId,
  pluginDetailOverride,
  onSuggestName,
  onSuggestAvatar
}: {
  value?: ExternalDatasetConfigType;
  onChange: (next: ExternalDatasetConfigType) => void;
  datasetId?: string;
  lockedPluginId?: string;
  pluginDetailOverride?: Partial<ExternalDatasetDetailType>;
  onSuggestName?: (name: string) => void;
  onSuggestAvatar?: (icon: string) => void;
}) => {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const lang = i18n.language || 'zh-CN';

  const [remoteDatasets, setRemoteDatasets] = useState<ExternalDatasetRemoteItemType[]>([]);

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

  const selectedPlugin = useMemo<Partial<ExternalDatasetDetailType> | undefined>(() => {
    const targetPluginId = lockedPluginId || value?.pluginId;
    if (!targetPluginId) return undefined;
    const found = pluginList.find((item) => item.pluginId === targetPluginId);
    if (found) return found;
    if (pluginDetailOverride) return { pluginId: targetPluginId, ...pluginDetailOverride };
    return undefined;
  }, [lockedPluginId, pluginDetailOverride, pluginList, value?.pluginId]);

  const secretFields = useMemo(
    () => extractSecretFields(selectedPlugin?.secretSchema, lang),
    [lang, selectedPlugin?.secretSchema]
  );

  const supportedEvents = selectedPlugin?.supportedEvents ?? ['search'];
  const supportsValidate = supportedEvents.includes('validate');
  const supportsListDatasets = supportedEvents.includes('listDatasets');

  const updateConfig = (patch: Partial<ExternalDatasetConfigType>) => {
    const pluginId = patch.pluginId ?? value?.pluginId ?? lockedPluginId ?? '';
    onChange({
      pluginId,
      source: value?.source ?? 'system',
      ...(value?.remoteDatasetId ? { remoteDatasetId: value.remoteDatasetId } : {}),
      ...(value?.remoteDatasetName ? { remoteDatasetName: value.remoteDatasetName } : {}),
      ...(value?.secrets ? { secrets: value.secrets } : {}),
      ...patch
    });
  };

  const handleSecretFieldChange = (fieldKey: string, fieldVal: unknown) => {
    updateConfig({
      secrets: {
        ...(value?.secrets ?? {}),
        [fieldKey]: fieldVal
      }
    });
  };

  const handleSelectPlugin = (plugin: ExternalDatasetDetailType) => {
    setRemoteDatasets([]);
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

  const { runAsync: runValidate, loading: validating } = useRequest(
    async () => {
      if (!value?.pluginId) return;
      const res = await postValidateExternalDataset({
        ...(datasetId ? { datasetId } : {}),
        pluginId: value.pluginId,
        source: value.source,
        remoteDatasetId: value.remoteDatasetId,
        secrets: value.secrets
      });
      toast({
        status: res.ok ? 'success' : 'error',
        title: res.ok
          ? t('dataset:external_dataset_validate_success')
          : res.message || t('dataset:external_dataset_validate_failed')
      });
    },
    { manual: true }
  );

  const { runAsync: runListRemoteDatasets, loading: loadingRemoteDatasets } = useRequest(
    async () => {
      if (!value?.pluginId) return;
      const res = await postListRemoteExternalDatasets({
        ...(datasetId ? { datasetId } : {}),
        pluginId: value.pluginId,
        source: value.source,
        secrets: value.secrets,
        input: {
          page: 1,
          pageSize: 100
        }
      });
      setRemoteDatasets(res.datasets);
      if (res.datasets.length === 0) {
        toast({
          status: 'info',
          title: t('dataset:external_dataset_remote_empty')
        });
      } else {
        toast({
          status: 'success',
          title: t('dataset:external_dataset_remote_loaded', { count: res.datasets.length })
        });
      }
    },
    { manual: true }
  );

  const remoteDatasetOptions = useMemo(
    () =>
      remoteDatasets.map((item) => ({
        value: item.id,
        label: item.name,
        description: item.description ? `${item.description} · ${item.id}` : item.id,
        searchText: `${item.name} ${item.id} ${item.description ?? ''}`
      })),
    [remoteDatasets]
  );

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
            <Alert status={'warning'} borderRadius={'md'} fontSize={'xs'}>
              <AlertIcon />
              {t('dataset:external_dataset_no_plugin_tip')}
            </Alert>
          ) : (
            <Flex gap={2} wrap={'wrap'}>
              {pluginList.map((plugin) => {
                const isSelected = value?.pluginId === plugin.pluginId;
                const displayName = parseI18nString(plugin.name as any, lang) || plugin.pluginId;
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
          {secretFields.map((field) => {
            const currentVal = value?.secrets?.[field.key] ?? field.defaultValue ?? '';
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
                {field.enum && field.enum.length > 0 ? (
                  <MySelect
                    w={'100%'}
                    h={'32px'}
                    bg={'myWhite.600'}
                    value={String(currentVal)}
                    list={field.enum.map((opt) => ({ label: opt, value: opt }))}
                    onChange={(val) => handleSecretFieldChange(field.key, val)}
                  />
                ) : field.type === 'number' || field.type === 'integer' ? (
                  <Input
                    size={'sm'}
                    type={'number'}
                    step={'any'}
                    bg={'myWhite.600'}
                    placeholder={field.description}
                    value={currentVal === '' ? '' : Number(currentVal)}
                    onChange={(e) =>
                      handleSecretFieldChange(
                        field.key,
                        e.target.value === '' ? undefined : Number(e.target.value)
                      )
                    }
                  />
                ) : (
                  <Input
                    size={'sm'}
                    type={field.isSecret ? 'password' : 'text'}
                    bg={'myWhite.600'}
                    placeholder={field.description}
                    value={String(currentVal)}
                    onChange={(e) => handleSecretFieldChange(field.key, e.target.value)}
                  />
                )}
              </Box>
            );
          })}

          {(supportsValidate || supportsListDatasets) && (
            <HStack spacing={2} pt={1}>
              {supportsValidate && (
                <Button
                  size={'xs'}
                  variant={'whitePrimary'}
                  isLoading={validating}
                  onClick={() => runValidate()}
                >
                  {t('dataset:external_dataset_test_connection')}
                </Button>
              )}
              {supportsListDatasets && (
                <Button
                  size={'xs'}
                  variant={'whitePrimary'}
                  isLoading={loadingRemoteDatasets}
                  onClick={() => runListRemoteDatasets()}
                >
                  {t('dataset:external_dataset_load_remote_list')}
                </Button>
              )}
            </HStack>
          )}

          {supportsListDatasets && (
            <Box>
              <FormLabel required mb={1.5} fontSize={'sm'} color={'myGray.900'} fontWeight={500}>
                {t('dataset:external_dataset_remote_target')}
              </FormLabel>
              {remoteDatasets.length > 0 ? (
                <MySelect
                  w={'100%'}
                  bg={'myWhite.600'}
                  isSearch
                  searchPlaceholder={t('dataset:external_dataset_remote_keyword_placeholder')}
                  placeholder={t('dataset:external_dataset_remote_select_placeholder')}
                  value={value?.remoteDatasetId ?? ''}
                  valueLabel={
                    value?.remoteDatasetId
                      ? remoteDatasets.find((d) => d.id === value.remoteDatasetId)?.name ||
                        value.remoteDatasetName ||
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
              ) : (
                <Input
                  size={'sm'}
                  bg={'myWhite.600'}
                  placeholder={t('dataset:external_dataset_remote_id_placeholder')}
                  value={value?.remoteDatasetId ?? ''}
                  onChange={(e) =>
                    updateConfig({
                      remoteDatasetId: e.target.value,
                      remoteDatasetName: undefined
                    })
                  }
                />
              )}
            </Box>
          )}
        </>
      )}
    </VStack>
  );
};

export default ExternalDatasetForm;
