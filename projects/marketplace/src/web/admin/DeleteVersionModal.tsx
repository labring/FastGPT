import React from 'react';
import { Box, Button, Code, Flex, ModalBody, ModalFooter, Text, VStack } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/common/MyModal';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { MarketplaceCommunitySource } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type { AdminPluginType } from '@/global/admin/type';

export type DeleteVersionTarget = {
  pluginId: string;
  pluginName: string;
  version: string;
  source: string;
  type: AdminPluginType;
  etag?: string;
  totalVersions: number;
  isLatest: boolean;
};

type DeleteVersionModalProps = {
  target: DeleteVersionTarget | null;
  isDeleting: boolean;
  onClose: () => void;
  onConfirm: (target: DeleteVersionTarget) => void | Promise<void>;
};

/**
 * 删除插件指定版本的确认弹窗，明确展示 pluginId、version、type、source 与影响范围。
 */
const DeleteVersionModal = ({
  target,
  isDeleting,
  onClose,
  onConfirm
}: DeleteVersionModalProps) => {
  if (!target) return null;

  const isLastVersion = target.totalVersions <= 1;

  return (
    <MyModal
      isOpen={Boolean(target)}
      onClose={isDeleting ? undefined : onClose}
      iconSrc={'common/confirm/deleteTip'}
      title={'确认删除插件版本'}
      maxW={['92vw', '500px']}
      isCentered
      closeOnOverlayClick={!isDeleting}
    >
      <ModalBody>
        <VStack align={'stretch'} spacing={3.5}>
          <Text fontSize={'sm'} color={'myGray.700'}>
            即将调用 <Code fontSize={'xs'}>POST /api/admin/pkg/delete</Code> 删除该版本在 MongoDB
            中的索引记录以及 S3 中对应的 <Code fontSize={'xs'}>.pkg</Code>、manifest
            和静态资源文件。此操作不可恢复。
          </Text>

          <Box
            p={3.5}
            borderRadius={'md'}
            bg={'myGray.50'}
            border={'1px solid'}
            borderColor={'myGray.200'}
          >
            <VStack align={'stretch'} spacing={2} fontSize={'xs'}>
              <Flex justifyContent={'space-between'} gap={3}>
                <Text color={'myGray.500'} flexShrink={0}>
                  插件名称
                </Text>
                <Text fontWeight={'semibold'} color={'myGray.900'} textAlign={'right'}>
                  {target.pluginName}
                </Text>
              </Flex>
              <Flex justifyContent={'space-between'} gap={3} alignItems={'center'}>
                <Text color={'myGray.500'} flexShrink={0}>
                  插件 ID
                </Text>
                <Code fontSize={'xs'}>{target.pluginId}</Code>
              </Flex>
              <Flex justifyContent={'space-between'} gap={3} alignItems={'center'}>
                <Text color={'myGray.500'} flexShrink={0}>
                  目标版本
                </Text>
                <Flex alignItems={'center'} gap={1.5}>
                  <Code fontSize={'xs'} colorScheme={'red'}>
                    v{target.version}
                  </Code>
                  {target.isLatest && (
                    <MyTag colorSchema={'blue'} type={'borderFill'}>
                      当前最新
                    </MyTag>
                  )}
                </Flex>
              </Flex>
              <Flex justifyContent={'space-between'} gap={3} alignItems={'center'}>
                <Text color={'myGray.500'} flexShrink={0}>
                  类型 / 来源
                </Text>
                <Flex alignItems={'center'} gap={1.5}>
                  <MyTag
                    colorSchema={target.type === 'moderation' ? 'purple' : 'blue'}
                    type={'borderFill'}
                  >
                    {target.type === 'moderation' ? '内容审核 (moderation)' : '系统工具 (tool)'}
                  </MyTag>
                  <MyTag
                    colorSchema={target.source === MarketplaceCommunitySource ? 'green' : 'gray'}
                    type={'borderFill'}
                  >
                    {target.source}
                  </MyTag>
                </Flex>
              </Flex>
              {target.etag && (
                <Flex justifyContent={'space-between'} gap={3} alignItems={'center'}>
                  <Text color={'myGray.500'} flexShrink={0}>
                    ETag
                  </Text>
                  <MyTooltip label={target.etag} showOnlyWhenOverflow>
                    <Text fontFamily={'mono'} color={'myGray.600'} isTruncated maxW={'260px'}>
                      {target.etag}
                    </Text>
                  </MyTooltip>
                </Flex>
              )}
            </VStack>
          </Box>

          {isLastVersion ? (
            <Box
              p={3}
              borderRadius={'md'}
              bg={'red.50'}
              border={'1px solid'}
              borderColor={'red.200'}
              color={'red.700'}
              fontSize={'xs'}
            >
              注意：这是该插件在市场中的<strong>唯一版本</strong>
              ，删除后该插件将从市场列表中完全移除（历史下载统计记录仍保留在数据库）。
            </Box>
          ) : target.isLatest ? (
            <Box
              p={3}
              borderRadius={'md'}
              bg={'yellow.50'}
              border={'1px solid'}
              borderColor={'yellow.200'}
              color={'yellow.800'}
              fontSize={'xs'}
            >
              注意：删除当前最新版本后，前台市场将自动回退展示剩余最高版本（剩余{' '}
              {target.totalVersions - 1} 个版本）。
            </Box>
          ) : null}
        </VStack>
      </ModalBody>
      <ModalFooter gap={2}>
        <Button variant={'whiteBase'} onClick={onClose} isDisabled={isDeleting}>
          取消
        </Button>
        <Button
          variant={'dangerFill'}
          isLoading={isDeleting}
          loadingText={'删除中...'}
          onClick={() => onConfirm(target)}
        >
          确认删除 v{target.version}
        </Button>
      </ModalFooter>
    </MyModal>
  );
};

export default DeleteVersionModal;
