'use client';
import React, { useState } from 'react';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import {
  Box,
  Flex,
  Button,
  Input,
  SimpleGrid,
  Select,
  Table,
  Thead,
  Tbody,
  Tr,
  Th,
  Td,
  Center,
  Fade
} from '@chakra-ui/react';
import { useForm } from 'react-hook-form';
import { postCreateApp } from '@/web/core/app/api';
import { useUploadAvatar } from '@fastgpt/web/common/file/hooks/useUploadAvatar';
import { getUploadAvatarPresignedUrl } from '@/web/common/file/api';
import { useRouter } from 'next/router';
import { getEmptyAppsTemplate } from '@/web/core/app/templates';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { AppTypeEnum, ToolTypeList } from '@fastgpt/global/core/app/constants';
import MyIcon from '@fastgpt/web/components/common/Icon';
import {
  getTemplateMarketItemDetail,
  getTemplateMarketItemList
} from '@/web/core/app/api/template';
import { createAppTypeMap } from '@/pageComponents/app/constants';
import MyImage from '@fastgpt/web/components/common/Image/MyImage';
import LeftRadio from '@fastgpt/web/components/common/Radio/LeftRadio';
import { McpAuthTabs, McpRegistrationSwitch } from '@/components/core/app/McpAuthControls';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { postStartMcpOAuth } from '@/web/core/app/api/mcpToolsOAuth';
import {
  buildMcpOAuthStartBody,
  getMcpOAuthErrorCode,
  validateMcpOAuthManualClient
} from '@/pageComponents/app/detail/Edit/MCPTools/oauth/utils';
import HeaderAuthForm from '@/components/common/secret/HeaderAuthForm';
import type { HeaderSecretConfigType } from '@/components/common/secret/HeaderAuthConfig';
import type { McpToolConfigType } from '@fastgpt/global/core/app/tool/mcpTool/type';
import type { StoreSecretValueType } from '@fastgpt/global/common/secret/type';
import type { McpOAuthClientMode } from '@fastgpt/global/core/app/tool/mcpTool/oauth';
import { postCreateHttpTools } from '@/web/core/app/api/httpTools';
import { getMCPTools, postCreateMCPTools } from '@/web/core/app/api/mcpTools';
import { headerValue2StoreHeader } from '@/components/common/secret/HeaderAuthConfig';
import AppTypeCard from '@/pageComponents/app/create/AppTypeCard';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import MyBox from '@fastgpt/web/components/common/MyBox';
import {
  type HttpToolType,
  HttpToolTypeEnum
} from '@fastgpt/global/core/app/tool/httpTool/constants';
import {
  getAppDetailRoute,
  getSafeExperienceUrl,
  isWorkflowAppType,
  openExperienceUrl
} from '@/web/core/app/utils';

type FormType = {
  avatar: string;
  name: string;
  // http
  createType?: HttpToolType;
  // mcp
  mcpUrl?: string;
  mcpToolList?: McpToolConfigType[];
  mcpAuthMode?: 'headers' | 'oauth';
  mcpHeaderSecret?: HeaderSecretConfigType;
  mcpClientMode?: McpOAuthClientMode;
  mcpScope?: string;
};

export type CreateAppType =
  | AppTypeEnum.chatAgent
  | AppTypeEnum.simple
  | AppTypeEnum.workflow
  | AppTypeEnum.workflowTool
  | AppTypeEnum.mcpToolSet
  | AppTypeEnum.httpToolSet;

const CreateAppsPage = () => {
  const { t } = useSafeTranslation();
  const router = useRouter();
  const { isPc } = useSystem();
  const oauthEnabled = useSystemStore((store) => store.feConfigs?.mcpOAuthEnabled === true);
  const [manualClientId, setManualClientId] = useState('');
  const [manualSecret, setManualSecret] = useState('');
  const [manualMethod, setManualMethod] = useState('client_secret_basic');
  const { query } = router;
  const { parentId, appType } = query;

  const [selectedAppType, setSelectedAppType] = useState<CreateAppType>(
    (appType as CreateAppType) || AppTypeEnum.chatAgent
  );
  const [creatingTemplateId, setCreatingTemplateId] = useState<string | null>(null);
  const isToolType = ToolTypeList.includes(selectedAppType);

  const { data: templateData, loading: isLoadingTemplates } = useRequest(
    () => getTemplateMarketItemList({ isQuickTemplate: true, type: selectedAppType }),
    {
      manual: false,
      refreshDeps: [selectedAppType]
    }
  );

  const { register, setValue, watch, handleSubmit } = useForm<FormType>({
    defaultValues: {
      avatar: createAppTypeMap[selectedAppType]?.icon || '',
      name: '',
      createType: HttpToolTypeEnum.batch,
      mcpUrl: '',
      mcpHeaderSecret: { customs: [{ key: '', value: { value: '' } }] },
      mcpClientMode: 'auto',
      mcpScope: ''
    }
  });
  const avatar = watch('avatar');
  const createType = watch('createType');
  const mcpUrl = watch('mcpUrl');
  const mcpAuthMode = watch('mcpAuthMode') ?? (oauthEnabled ? 'oauth' : 'headers');
  const mcpHeaderSecret = watch('mcpHeaderSecret');
  const mcpToolList = watch('mcpToolList');
  const mcpClientMode = watch('mcpClientMode') || 'auto';

  const { Component: AvatarUploader, handleFileSelectorOpen: handleAvatarSelectorOpen } =
    useUploadAvatar(getUploadAvatarPresignedUrl, {
      onSuccess(avatar) {
        setValue('avatar', avatar);
      }
    });

  const { run: runGetMCPTools, loading: isGettingMCPTools } = useRequest(
    (data: { url: string; headerSecret: StoreSecretValueType }) => getMCPTools(data),
    {
      onSuccess: (res: McpToolConfigType[]) => {
        setValue('mcpToolList', res);
      },
      errorToast: t('app:MCP_tools_parse_failed')
    }
  );

  const { runAsync: onClickCreate, loading: isCreating } = useRequest(
    async (
      {
        avatar,
        name,
        createType,
        mcpUrl,
        mcpAuthMode: selectedAuthMode = mcpAuthMode,
        mcpHeaderSecret,
        mcpClientMode,
        mcpScope
      }: FormType,
      templateId?: string
    ) => {
      if (templateId) {
        setCreatingTemplateId(templateId);
      }

      const appType = selectedAppType;
      const baseParams = {
        parentId: parentId as string,
        avatar: avatar,
        name: name?.trim() || t('app:unnamed_app')
      };

      const appId = await (async () => {
        if (appType === AppTypeEnum.mcpToolSet) {
          if (selectedAuthMode === 'oauth') {
            // OAuth 模式不使用 header 密钥；允许未解析工具（toolList=[]）直接创建，
            // 创建后到工具集详情页继续授权。
            return postCreateMCPTools({
              ...baseParams,
              url: mcpUrl || '',
              authMode: 'oauth',
              clientMode: mcpClientMode || 'auto',
              ...(mcpScope?.trim() ? { scope: mcpScope.trim() } : {}),
              toolList: []
            });
          }

          const headerSecret = headerValue2StoreHeader({
            customs: mcpHeaderSecret?.customs?.filter((header) => header.key.trim())
          });
          const toolList = await getMCPTools({ url: mcpUrl || '', headerSecret });
          if (!toolList.length) throw new Error(t('app:no_mcp_tools_list'));
          return postCreateMCPTools({
            ...baseParams,
            url: (mcpUrl || '').trim(),
            authMode: 'headers',
            headerSecret,
            toolList
          });
        }

        if (appType === AppTypeEnum.httpToolSet) {
          return postCreateHttpTools({
            ...baseParams,
            createType: createType || HttpToolTypeEnum.batch
          });
        }

        if (templateId) {
          const templateDetail = await getTemplateMarketItemDetail(templateId);
          return postCreateApp({
            ...baseParams,
            avatar: templateDetail.avatar,
            name: templateDetail.name,
            type: appType,
            nodes: templateDetail.workflow.nodes || [],
            edges: templateDetail.workflow.edges || [],
            chatConfig: templateDetail.workflow.chatConfig || {},
            referenceSnapshots: templateDetail.workflow.referenceSnapshots,
            templateId: templateDetail.templateId
          });
        }

        const emptyTemplate = getEmptyAppsTemplate(t);
        return postCreateApp({
          ...baseParams,
          type: appType,
          nodes: emptyTemplate[appType].nodes,
          edges: emptyTemplate[appType].edges,
          chatConfig: emptyTemplate[appType].chatConfig
        });
      })();

      if (appType === AppTypeEnum.mcpToolSet && selectedAuthMode === 'oauth') {
        try {
          const client =
            mcpClientMode === 'manual'
              ? validateMcpOAuthManualClient({
                  clientId: manualClientId,
                  clientSecret: manualSecret,
                  tokenEndpointAuthMethod: manualMethod
                }).value
              : undefined;
          const { authorizationUrl } = await postStartMcpOAuth(
            buildMcpOAuthStartBody({
              appId,
              clientMode: mcpClientMode ?? 'auto',
              scope: mcpScope,
              manualClient: client
            })
          );
          setManualSecret('');
          window.location.assign(authorizationUrl);
          return;
        } catch (error) {
          await router.replace({
            pathname: '/app/detail',
            query: {
              appId,
              oauth: 'error',
              code: getMcpOAuthErrorCode(error) ?? 'mcp_oauth_internal_error'
            }
          });
          return;
        }
      }
      return { appId, appType };
    },
    {
      onSuccess(result) {
        if (!result) return;
        const { appId, appType } = result;
        router.push(
          getAppDetailRoute({
            appId,
            openWorkflowBuilder: isWorkflowAppType(appType)
          })
        );
      },
      successToast: t('common:create_success'),
      errorToast: t('common:create_failed')
    }
  );

  return (
    <Box h={'100vh'} overflow={'hidden'}>
      <Flex px={2} py={3} bg={'myGray.25'}>
        <Button
          variant={'transparentBase'}
          leftIcon={<MyIcon name={'common/backLight'} w={4} color={'myGray.600'} />}
          onClick={() =>
            router.replace(
              ToolTypeList.includes(appType as CreateAppType)
                ? '/dashboard/tool'
                : '/dashboard/agent'
            )
          }
          fontSize={'20px'}
        >
          {t('common:Create') + (isToolType ? t('app:type.Tool') : ' Agent')}
        </Button>
      </Flex>
      <Flex bg={'white'} flex={1} gap={7} p={6} h={'calc(100vh - 60px)'}>
        <Flex
          flex={1}
          p={6}
          flexDirection={'column'}
          rounded={'16px'}
          boxShadow={'0 4px 22.1px 0 rgba(130, 141, 168, 0.20)'}
          h={'full'}
          overflow={'auto'}
          sx={{
            scrollbarWidth: 'thin',
            scrollbarColor: 'var(--chakra-colors-myGray-300) transparent',
            '&::-webkit-scrollbar': {
              width: '6px'
            },
            '&::-webkit-scrollbar-thumb': {
              background: 'rgba(0, 0, 0, 0.06)',
              borderRadius: '3px'
            },
            '&:hover::-webkit-scrollbar-thumb': {
              background: 'rgba(0, 0, 0, 0.10)'
            },
            '&::-webkit-scrollbar-thumb:hover': {
              background: 'rgba(0, 0, 0, 0.15)'
            }
          }}
        >
          <Box mb={5} borderBottom={'1px solid'} borderColor={'myGray.200'}>
            <Box color={'myGray.900'} fontWeight={'medium'} mb={2.5}>
              {(isToolType ? t('app:type.Tool') : 'Agent ') + t('common:support.standard.type')}
            </Box>
            <SimpleGrid columns={3} gap={2.5} pb={5}>
              {Object.values(createAppTypeMap)
                .filter((option) =>
                  isToolType
                    ? ToolTypeList.includes(option.type as CreateAppType)
                    : !ToolTypeList.includes(option.type as CreateAppType)
                )
                .map((option) => (
                  <AppTypeCard
                    key={option.type}
                    selectedAppType={selectedAppType}
                    onClick={() => {
                      setSelectedAppType(option.type as CreateAppType);
                      setValue(
                        'avatar',
                        createAppTypeMap[option.type as CreateAppType]?.icon || ''
                      );
                    }}
                    option={option}
                  />
                ))}
            </SimpleGrid>
          </Box>
          {selectedAppType === AppTypeEnum.mcpToolSet && (
            <Box mb={5}>
              <Box as="label" htmlFor="mcp-url" fontWeight="medium">
                {t('app:MCP_tools_url')}
              </Box>
              <Flex gap={2} mt={2.5}>
                <Input
                  id="mcp-url"
                  placeholder={t('app:MCP_tools_url_placeholder')}
                  {...register('mcpUrl', {
                    required: true
                  })}
                />
              </Flex>
            </Box>
          )}
          <Box mb={5}>
            <Box color={'myGray.900'} fontWeight={'medium'} mb={2.5} letterSpacing={'0.15px'}>
              {t('common:avatar_and_name')}
            </Box>
            <Flex alignItems={'center'}>
              <MyTooltip label={t('common:set_avatar')}>
                <Flex
                  borderRadius={'6px'}
                  w={10}
                  h={10}
                  border={'1px solid'}
                  borderColor={'myGray.200'}
                  justifyContent={'center'}
                  alignItems={'center'}
                  mr={2.5}
                >
                  <Avatar
                    src={avatar}
                    borderRadius={'4.667px'}
                    cursor={'pointer'}
                    onClick={handleAvatarSelectorOpen}
                  />
                </Flex>
              </MyTooltip>
              <Input
                flex={1}
                mr={selectedAppType !== AppTypeEnum.mcpToolSet ? 3 : 0}
                placeholder={t('app:unnamed_app')}
                {...register('name')}
              />
              {selectedAppType !== AppTypeEnum.mcpToolSet && (
                <Button
                  isLoading={isCreating}
                  onClick={handleSubmit((data) => onClickCreate(data))}
                >
                  {t('common:Create')}
                </Button>
              )}
            </Flex>
          </Box>
          {templateData?.list && templateData.list.length > 0 && (
            <Box>
              <Flex justifyContent={'space-between'} mb={2.5}>
                <Box color={'myGray.900'} fontWeight={'medium'}>
                  {t('app:create_by_template')}
                </Box>
                <Flex
                  alignItems={'center'}
                  cursor={'pointer'}
                  onClick={() => router.push('/dashboard/templateMarket')}
                >
                  <Box fontSize={'mini'} fontWeight={'medium'}>
                    {t('common:template_market')}
                  </Box>
                  <MyIcon
                    name={'core/chat/chevronRight'}
                    w={'14px'}
                    h={'14px'}
                    color={'myGray.500'}
                  />
                </Flex>
              </Flex>
              <Fade in={!isLoadingTemplates && templateData?.list && templateData.list.length > 0}>
                <SimpleGrid columns={[1, 3]} gridGap={2.5}>
                  {templateData.list.map((item) => {
                    const experienceUrl = getSafeExperienceUrl(item.experienceUrl);
                    const onCreate = () => {
                      if (!creatingTemplateId) {
                        handleSubmit((data) => onClickCreate(data, item.templateId))();
                      }
                    };
                    const cardRevealStyles = {
                      boxShadow:
                        '0 4px 10px 0 rgba(19, 51, 107, 0.08), 0 0 1px 0 rgba(19, 51, 107, 0.08)',
                      '& .template-intro': { opacity: 0 },
                      '& .template-actions': { opacity: 1, pointerEvents: 'auto' }
                    };
                    const actionBtnProps = {
                      as: 'button' as const,
                      type: 'button' as const,
                      flex: 1,
                      minW: 0,
                      h: '36px',
                      px: 2,
                      rounded: 'sm',
                      fontSize: '14px',
                      fontWeight: 'medium',
                      color: 'primary.700',
                      bg: 'transparent',
                      whiteSpace: 'nowrap' as const,
                      cursor: 'pointer',
                      alignItems: 'center',
                      justifyContent: 'center',
                      _hover: { bg: 'myGray.05' },
                      _focusVisible: {
                        bg: 'myGray.05',
                        outline: '2px solid',
                        outlineColor: 'primary.500',
                        outlineOffset: '1px'
                      }
                    };

                    return (
                      <MyBox
                        key={item.templateId}
                        p={4}
                        borderRadius={'10px'}
                        border={'1px solid'}
                        borderColor={'myGray.200'}
                        cursor={experienceUrl ? 'default' : 'pointer'}
                        boxShadow={'none'}
                        bg={'white'}
                        _hover={cardRevealStyles}
                        sx={{ '&:has(:focus-visible)': cardRevealStyles }}
                        isLoading={creatingTemplateId === item.templateId}
                        onClick={experienceUrl ? undefined : onCreate}
                      >
                        <Box
                          position={'relative'}
                          h={28}
                          borderRadius={'12px'}
                          overflow={'hidden'}
                          mb={2}
                        >
                          <Avatar
                            src={item.avatar}
                            position={'absolute'}
                            w={'full'}
                            opacity={0.5}
                            top={'50%'}
                            transform={'translate(0, -50%)'}
                            filter={'blur(20px)'}
                            zIndex={0}
                          />
                          <Box
                            position={'absolute'}
                            top={0}
                            left={0}
                            right={0}
                            bottom={0}
                            opacity={0.08}
                            background={
                              'linear-gradient(180deg, rgba(51, 51, 51, 0.00) 50%, #333 131.5%)'
                            }
                            zIndex={1}
                          />

                          <Box
                            position={'absolute'}
                            top={'50%'}
                            left={'50%'}
                            transform={'translate(-50%, -50%)'}
                            zIndex={2}
                          >
                            <Avatar src={item.avatar} w={6} borderRadius={'4px'} />
                          </Box>
                        </Box>

                        <Box color={'myGray.900'}>{t(item.name)}</Box>
                        <Box position={'relative'} h={'36px'} mt={1}>
                          <Box
                            className="template-intro"
                            fontSize={'mini'}
                            color={'myGray.500'}
                            noOfLines={2}
                            lineHeight={'18px'}
                            transition={'opacity 0.15s ease-in-out'}
                          >
                            {t(item.intro)}
                          </Box>
                          <Flex
                            className="template-actions"
                            position={'absolute'}
                            inset={0}
                            gap={2}
                            alignItems={'center'}
                            opacity={0}
                            pointerEvents={'none'}
                            transition={'opacity 0.15s ease-in-out'}
                          >
                            {experienceUrl && (
                              <Flex
                                {...actionBtnProps}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openExperienceUrl(experienceUrl);
                                }}
                              >
                                {t('app:templateMarket.online_preview')}
                              </Flex>
                            )}
                            <Flex
                              {...actionBtnProps}
                              onClick={(e) => {
                                e.stopPropagation();
                                onCreate();
                              }}
                            >
                              {t('app:templateMarket.Use')}
                            </Flex>
                          </Flex>
                        </Box>
                      </MyBox>
                    );
                  })}
                </SimpleGrid>
              </Fade>
            </Box>
          )}

          {/* mcp */}
          {selectedAppType === AppTypeEnum.mcpToolSet && (
            <>
              {oauthEnabled && (
                <Box mb={4}>
                  <McpAuthTabs
                    value={mcpAuthMode}
                    onChange={(mode) => {
                      setValue('mcpAuthMode', mode);
                    }}
                  />
                </Box>
              )}
              {mcpAuthMode === 'oauth' ? (
                <Box mb={5}>
                  <McpRegistrationSwitch
                    value={mcpClientMode}
                    onChange={(mode) => setValue('mcpClientMode', mode)}
                  />
                  {mcpClientMode === 'manual' && (
                    <Flex mt={4} direction="column" gap={2}>
                      <Input
                        aria-label={t('common:mcpOAuth.manual_client_id')}
                        placeholder={t('common:mcpOAuth.manual_client_id')}
                        value={manualClientId}
                        onChange={(event) => setManualClientId(event.target.value)}
                      />
                      <Select
                        aria-label={t('common:mcpOAuth.manual_auth_method')}
                        value={manualMethod}
                        onChange={(event) => setManualMethod(event.target.value)}
                      >
                        {['client_secret_basic', 'client_secret_post', 'none'].map((method) => (
                          <option key={method}>{method}</option>
                        ))}
                      </Select>
                      {manualMethod !== 'none' && (
                        <Input
                          type="password"
                          autoComplete="new-password"
                          aria-label={t('common:mcpOAuth.manual_client_secret')}
                          placeholder={t('common:mcpOAuth.manual_client_secret')}
                          value={manualSecret}
                          onChange={(event) => setManualSecret(event.target.value)}
                        />
                      )}
                    </Flex>
                  )}
                  <Box mt={4}>
                    <Box fontSize={'sm'} color={'myGray.700'} fontWeight={'medium'} mb={2}>
                      {t('common:mcpOAuth.scope')}
                    </Box>
                    <Input
                      h={8}
                      fontSize={'sm'}
                      bg={'white'}
                      placeholder={t('common:mcpOAuth.scope_placeholder')}
                      {...register('mcpScope')}
                    />
                    <Box mt={2} fontSize={'xs'} color={'myGray.500'}>
                      {t('common:mcpOAuth.scope_default_hint')}
                    </Box>
                  </Box>
                </Box>
              ) : (
                <Box mb={5}>
                  <HeaderAuthForm
                    customOnly
                    headerSecretValue={mcpHeaderSecret || {}}
                    onChange={(data) => {
                      setValue('mcpHeaderSecret', data);
                    }}
                    bg={'white'}
                  />
                </Box>
              )}

              {mcpAuthMode !== 'oauth' && (
                <>
                  <Flex justifyContent={'end'} mb={5}>
                    <Button
                      size={'sm'}
                      variant={'whitePrimary'}
                      h={8}
                      isDisabled={!mcpUrl?.trim()}
                      isLoading={isGettingMCPTools}
                      onClick={() => {
                        const trimmedUrl = mcpUrl?.trim();
                        if (!trimmedUrl) return;
                        const headerSecret = headerValue2StoreHeader(mcpHeaderSecret || {});
                        runGetMCPTools({
                          url: trimmedUrl,
                          headerSecret
                        });
                      }}
                    >
                      {t('common:Parse')}
                    </Button>
                  </Flex>

                  <Box mb={5}>
                    <Box color={'myGray.900'} fontWeight={'medium'} mb={2.5}>
                      {t('app:MCP_tools_list')}
                    </Box>
                    <Box
                      borderRadius={'md'}
                      overflow={'hidden'}
                      borderWidth={'1px'}
                      position={'relative'}
                    >
                      <FixedTableContainer flush tableVariant={'flat'} maxH={360} minH={200}>
                        <Table bg={'white'}>
                          <Thead bg={'myGray.50'}>
                            <Tr>
                              <Th fontSize={'mini'} py={0} h={'34px'}>
                                {t('common:Name')}
                              </Th>
                              <Th fontSize={'mini'} py={0} h={'34px'}>
                                {t('common:plugin.Description')}
                              </Th>
                            </Tr>
                          </Thead>
                          <Tbody>
                            {(mcpToolList || []).map((item: McpToolConfigType) => (
                              <Tr key={item.name} height={'28px'}>
                                <Td
                                  fontSize={'mini'}
                                  color={'myGray.900'}
                                  fontWeight={'medium'}
                                  py={2}
                                  maxW={'50%'}
                                  overflow={'hidden'}
                                  textOverflow={'ellipsis'}
                                  whiteSpace={'nowrap'}
                                >
                                  {item.name}
                                </Td>
                                <Td
                                  fontSize={'mini'}
                                  color={'myGray.900'}
                                  fontWeight={'medium'}
                                  py={2}
                                  maxW={'50%'}
                                  overflow={'hidden'}
                                  textOverflow={'ellipsis'}
                                  whiteSpace={'nowrap'}
                                >
                                  {item.description}
                                </Td>
                              </Tr>
                            ))}
                          </Tbody>
                        </Table>
                      </FixedTableContainer>
                      {(!mcpToolList || mcpToolList.length === 0) && (
                        <Center
                          position={'absolute'}
                          top={0}
                          left={0}
                          right={0}
                          bottom={0}
                          fontSize={'mini'}
                          color={'myGray.500'}
                          bg={'white'}
                        >
                          {t('app:no_mcp_tools_list')}
                        </Center>
                      )}
                    </Box>
                  </Box>
                </>
              )}

              <Flex justifyContent={'end'}>
                <Button
                  isLoading={isCreating}
                  isDisabled={
                    !mcpUrl?.trim() ||
                    (mcpAuthMode === 'headers' && (!mcpToolList || mcpToolList.length === 0)) ||
                    (mcpAuthMode === 'oauth' &&
                      mcpClientMode === 'manual' &&
                      !validateMcpOAuthManualClient({
                        clientId: manualClientId,
                        clientSecret: manualSecret,
                        tokenEndpointAuthMethod: manualMethod
                      }).ok) ||
                    (mcpAuthMode === 'headers' &&
                      mcpHeaderSecret?.customs?.some(
                        ({ key, value }) => !key.trim() && 'value' in value && !!value.value
                      ))
                  }
                  onClick={handleSubmit((data) => onClickCreate(data))}
                >
                  {mcpAuthMode === 'oauth'
                    ? t('common:mcpOAuth.create_authorize')
                    : t('common:Create')}
                </Button>
              </Flex>
            </>
          )}

          {/* http */}
          {selectedAppType === AppTypeEnum.httpToolSet && (
            <>
              <Box mb={5}>
                <Flex alignItems={'center'} mb={2.5}>
                  <Box color={'myGray.900'} fontWeight={'medium'}>
                    {t('app:HTTPTools_Create_Type')}
                  </Box>
                  <Flex ml={'auto'} alignItems={'center'} gap={1}>
                    <MyIcon name={'common/info'} w={'14px'} h={'14px'} color={'myGray.500'} />
                    <Box fontSize={'xs'} color={'myGray.500'}>
                      {t('app:HTTPTools_Create_Type_Tip')}
                    </Box>
                  </Flex>
                </Flex>
                <LeftRadio
                  list={[
                    {
                      title: t('app:type.Http batch'),
                      value: HttpToolTypeEnum.batch,
                      desc: t('app:type.Http batch tip')
                    },
                    {
                      title: t('app:type.Http manual'),
                      value: HttpToolTypeEnum.manual,
                      desc: t('app:type.Http manual tip')
                    }
                  ]}
                  value={createType || HttpToolTypeEnum.batch}
                  fontSize={'xs'}
                  onChange={(e) => setValue('createType', e as HttpToolType)}
                  defaultBg={'white'}
                  activeBg={'white'}
                  py={2}
                  px={3}
                  gridGap={2.5}
                />
              </Box>
            </>
          )}
        </Flex>
        {isPc && (
          <Box flex={1} position={'relative'}>
            <Box
              position={'relative'}
              zIndex={10}
              top={'60px'}
              left={'50%'}
              transform={'translateX(-50%)'}
              w={'full'}
            >
              <Flex alignItems={'center'} justifyContent={'center'}>
                <Box color={'myGray.900'} fontSize={'32px'} fontWeight={'medium'}>
                  {t(createAppTypeMap[selectedAppType].title)}
                </Box>
              </Flex>
              <Flex
                color={'myGray.500'}
                fontSize={'md'}
                letterSpacing={'0.5px'}
                px={16}
                mt={2.5}
                textAlign={'center'}
                justifyContent={'center'}
              >
                {t(createAppTypeMap[selectedAppType].description)}
              </Flex>
            </Box>
            <MyImage
              src={createAppTypeMap[selectedAppType].imgUrl}
              w={'full'}
              position={'relative'}
              top={0}
              left={0}
              right={0}
              bottom={0}
              style={{ pointerEvents: 'none' }}
            />
          </Box>
        )}
      </Flex>
      <AvatarUploader />
    </Box>
  );
};

export default CreateAppsPage;
