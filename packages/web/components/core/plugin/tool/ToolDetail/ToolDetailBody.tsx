import React, { useState, type ReactNode } from 'react';
import { Accordion, Box, Flex, SkeletonText, VStack } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import type { MarketplacePluginTypeRead } from '@fastgpt/global/core/plugin/marketplace/type';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import MyBox from '../../../../common/MyBox';
import LightRowTabs from '../../../../common/Tabs/LightRowTabs';
import { ParamSection, SubToolAccordionItem } from './components';
import ReadmeBox from './ReadmeBox';
import type { ToolDetailExtendedType } from './types';

type ToolDetailBodyProps = {
  parentTool?: Partial<ToolDetailExtendedType>;
  pluginType?: MarketplacePluginTypeRead;
  isToolSet: boolean;
  subTools: ToolDetailExtendedType[];
  readmeContent: string;
  loadingReadme?: boolean;
  actions?: ReactNode;
  activationAction?: ReactNode;
  showPoint?: boolean;
  showNewerVersionUpgradeTip?: boolean;
  useLowVersionCopy?: boolean;
  systemTitle?: string;
};

/**
 * 渲染工具详情 Drawer 的共享正文，操作区由调用方注入以适配不同业务入口。
 */
const ToolDetailBody = ({
  parentTool,
  pluginType,
  isToolSet,
  subTools,
  readmeContent,
  loadingReadme = false,
  actions,
  activationAction,
  showPoint = false,
  showNewerVersionUpgradeTip = false,
  useLowVersionCopy = false,
  systemTitle
}: ToolDetailBodyProps) => {
  const { t, i18n } = useTranslation();
  const isModeration = (pluginType ?? parentTool?.type) === 'moderation';
  const hasGuide = Boolean(parentTool?.courseUrl || parentTool?.readme || parentTool?.userGuide);
  const [activeTab, setActiveTab] = useState<'guide' | 'params'>(() =>
    isModeration ? 'guide' : 'params'
  );
  const effectiveTab = isModeration ? 'guide' : activeTab;
  const author = [parentTool?.author, systemTitle].find((value) => value?.trim()) ?? 'FastGPT';
  const readmeSource = [readmeContent, parentTool?.userGuide].find((value) => value?.trim()) ?? '';
  const hasActivation = Boolean(
    parentTool?.hasSystemSecret ||
    (parentTool?.secrets && parentTool.secrets.length > 0) ||
    (parentTool?.secretInputConfig && parentTool.secretInputConfig.length > 0) ||
    (parentTool?.inputList && parentTool.inputList.length > 0) ||
    (parentTool?.secretSchema?.properties &&
      Object.keys(parentTool.secretSchema.properties).length > 0)
  );

  return (
    <MyBox>
      <Flex gap={2} flexWrap="wrap">
        {parentTool?.tags?.map((tag) => (
          <Box
            key={tag}
            px={2}
            py={1}
            border={'1px solid'}
            borderRadius={'6px'}
            borderColor={'myGray.200'}
            fontSize={'10px'}
            fontWeight={'medium'}
            color={'myGray.700'}
          >
            {tag}
          </Box>
        ))}
      </Flex>
      <Box fontSize={'12px'} color="myGray.500" mt={3}>
        {selectPluginText(parentTool?.description, i18n.language)}
      </Box>
      <Box fontSize={'12px'} color="myGray.500" mt={3}>
        {`by ${author}`}
      </Box>

      {(parentTool?.engines?.pluginServer || parentTool?.compatible === false) && (
        <Flex mt={3} gap={1.5} alignItems={'center'} flexWrap={'wrap'}>
          {parentTool?.compatible === false && useLowVersionCopy && (
            <Box
              px={2}
              py={0.5}
              borderRadius={'6px'}
              fontSize={'11px'}
              fontWeight={'medium'}
              bg={'orange.50'}
              color={'orange.700'}
              border={'1px solid'}
              borderColor={'orange.200'}
            >
              {t('app:toolkit_no_available_version')}
            </Box>
          )}
          {parentTool?.engines?.pluginServer && (
            <>
              <Box fontWeight={'medium'} fontSize={'13px'} color={'myGray.900'}>
                {t('app:toolkit_plugin_server_requirement')}
              </Box>
              <Box
                px={2}
                py={0.5}
                borderRadius={'6px'}
                fontSize={'12px'}
                fontFamily={'mono'}
                bg={parentTool.compatible === false ? 'orange.50' : 'myGray.100'}
                color={parentTool.compatible === false ? 'orange.700' : 'myGray.700'}
                border={'1px solid'}
                borderColor={parentTool.compatible === false ? 'orange.200' : 'myGray.200'}
              >
                {parentTool.engines.pluginServer}
              </Box>
            </>
          )}
          {parentTool?.compatible === false && (
            <Box fontSize={'12px'} color={'orange.600'}>
              {useLowVersionCopy
                ? t('app:toolkit_plugin_version_too_low')
                : parentTool.engines?.pluginServer
                  ? t('app:toolkit_incompatible_version_tip', {
                      version: parentTool.engines.pluginServer
                    })
                  : t('app:toolkit_plugin_version_too_low')}
            </Box>
          )}
        </Flex>
      )}

      {showNewerVersionUpgradeTip &&
        parentTool?.compatible !== false &&
        parentTool?.latestVersion &&
        parentTool?.version &&
        parentTool.latestVersion !== parentTool.version && (
          <Box mt={2} fontSize={'12px'} color={'myGray.500'}>
            {t('app:toolkit_newer_version_requires_upgrade', {
              version: parentTool.latestVersion
            })}
          </Box>
        )}

      {actions && <Box mt={3}>{actions}</Box>}

      {showPoint && (
        <Flex mt={4} gap={1.5} alignItems={'center'}>
          <Box fontWeight={'medium'} fontSize={'14px'} color={'myGray.900'}>
            {t('app:toolkit_call_points_label')}
          </Box>
          <Box fontSize={'12px'} color={'myGray.600'}>
            {!!parentTool?.currentCost ? parentTool.currentCost : t('app:toolkit_no_call_points')}
          </Box>
        </Flex>
      )}

      {hasActivation && activationAction ? (
        <Flex
          my={4}
          py={3.5}
          borderTop={'1px solid'}
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
          alignItems={'center'}
          justifyContent={'space-between'}
          gap={2}
        >
          <Box fontWeight={'medium'} fontSize={'14px'} color={'myGray.900'}>
            {t('app:toolkit_activation_label')}
          </Box>
          {activationAction}
        </Flex>
      ) : (
        <Flex mt={4} gap={1.5} alignItems={'center'}>
          <Box fontWeight={'medium'} fontSize={'14px'} color={'myGray.900'}>
            {t('app:toolkit_activation_label')}
          </Box>
          <Box fontSize={'12px'} color={'myGray.600'}>
            {hasActivation
              ? t('app:toolkit_activation_required')
              : t('app:toolkit_activation_not_required')}
          </Box>
        </Flex>
      )}

      {(!isModeration || hasGuide) && (
        <Box mt={4}>
          <LightRowTabs
            list={[
              ...(!isModeration
                ? [
                    {
                      label: isToolSet
                        ? t('app:toolkit_tool_list')
                        : t('app:toolkit_params_description'),
                      value: 'params'
                    }
                  ]
                : []),
              ...(hasGuide ? [{ label: t('app:toolkit_user_guide'), value: 'guide' }] : [])
            ]}
            value={effectiveTab}
            onChange={(value) => {
              if (
                value === 'guide' &&
                parentTool?.courseUrl &&
                !parentTool?.readme &&
                !parentTool?.userGuide
              ) {
                window.open(parentTool.courseUrl, '_blank');
              } else {
                setActiveTab(value as 'guide' | 'params');
              }
            }}
            gap={4}
          />
          <Box h={'1px'} w={'full'} bg={'myGray.200'} mt={'-5px'} mx={1} />
        </Box>
      )}

      <Box mt={4}>
        {effectiveTab === 'guide' && (
          <VStack align="stretch" spacing={4} flex="1" minH="0">
            {loadingReadme ? (
              <SkeletonText noOfLines={8} spacing={3} skeletonHeight={3} />
            ) : (
              (parentTool?.readme || readmeContent || parentTool?.userGuide) && (
                <ReadmeBox source={readmeSource} courseUrl={parentTool?.courseUrl} />
              )
            )}
          </VStack>
        )}

        {!isModeration && effectiveTab === 'params' && (
          <VStack align="stretch" spacing={4}>
            {isToolSet && subTools.length > 0 && (
              <Accordion allowMultiple {...(subTools.length === 1 ? { defaultIndex: [0] } : {})}>
                {subTools.map((subTool) => (
                  <SubToolAccordionItem key={subTool.pluginId} tool={subTool} />
                ))}
              </Accordion>
            )}

            {!isToolSet && (
              <>
                {parentTool?.versionList?.[0]?.inputs &&
                  parentTool.versionList[0].inputs.length > 0 && (
                    <ParamSection
                      title={t('app:toolkit_inputs')}
                      params={parentTool.versionList[0].inputs}
                    />
                  )}
                {parentTool?.versionList?.[0]?.outputs &&
                  parentTool.versionList[0].outputs.length > 0 && (
                    <ParamSection
                      title={t('app:toolkit_outputs')}
                      params={parentTool.versionList[0].outputs}
                    />
                  )}
              </>
            )}
          </VStack>
        )}
      </Box>
    </MyBox>
  );
};

export default ToolDetailBody;
