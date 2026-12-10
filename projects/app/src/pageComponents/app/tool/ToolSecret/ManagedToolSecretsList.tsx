import { useSystemStore } from '@/web/common/system/useSystemStore';
import { deletePluginToolSecret } from '@/web/core/plugin/team/api';
import { Box, Button, Flex, IconButton, Skeleton, VStack } from '@chakra-ui/react';
import { isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import type { PluginToolSecretListItemType } from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import React, { useMemo, useState } from 'react';
import InlineSecretForm from './InlineSecretForm';
import ToolSecretCard from './ToolSecretCard';
import { notifyTeamSecretMutated } from './useInvalidTeamSecretsMap';

export type ManagedToolSecretsListProps = {
  toolId: string;
  source?: string;
  version?: string;
  inputList: InputConfigType[];
  mySecrets: PluginToolSecretListItemType[];
  teamSecrets: PluginToolSecretListItemType[];
  loading?: boolean;
  hasSystemSecret?: boolean;
  /** 选择模式（应用搭建弹窗）允许单选；管理模式（系统工具页）仅管理，不单选。 */
  selectable?: boolean;
  selectedSecretId?: string;
  isTeamSelected?: boolean;
  onSelectSecret?: (id: string) => void;
  onCreated?: (item: PluginToolSecretListItemType) => void;
  onUpdated?: (item: PluginToolSecretListItemType) => void;
  onDeleted?: (deletedId: string) => void;
  onRefresh: () => void;
  sectionTitleFontSize?: 'xs' | 'sm';
};

/**
 * 共享的「我的密钥」增删改与「团队密钥」只读分组组件。
 * 同时复用于系统工具管理弹窗（ToolSecretManageModal）与应用搭建激活弹窗（SecretInputForm），
 * 保证两处对托管密钥的管理能力、商业版隐藏规则、不可用置灰提示与统一空状态完全一致。
 */
const ManagedToolSecretsList = ({
  toolId,
  source,
  version,
  inputList,
  mySecrets,
  teamSecrets,
  loading = false,
  hasSystemSecret = false,
  selectable = false,
  selectedSecretId,
  isTeamSelected = false,
  onSelectSecret,
  onCreated,
  onUpdated,
  onDeleted,
  onRefresh,
  sectionTitleFontSize = 'xs'
}: ManagedToolSecretsListProps) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { feConfigs } = useSystemStore();
  const [isCreating, setIsCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  const { ConfirmModal, openConfirm } = useConfirm({
    type: 'delete'
  });

  const isPlus = Boolean(feConfigs?.isPlus);
  const effectiveHasSystemSecret = !isTeamPluginSource(source) && Boolean(hasSystemSecret);
  // 开源版隐藏「团队密钥」分组；商业版展示全部共享密钥（缺少当前版本必填字段时由卡片置灰不可选并提示缺失字段）。
  const visibleTeamSecrets = useMemo(() => (isPlus ? teamSecrets : []), [isPlus, teamSecrets]);

  const showUnifiedEmptyState =
    !loading &&
    !isCreating &&
    mySecrets.length === 0 &&
    visibleTeamSecrets.length === 0 &&
    !effectiveHasSystemSecret;

  const { runAsync: handleDelete, loading: deleting } = useRequest(
    async (id: string) => {
      await deletePluginToolSecret({ id });
      return id;
    },
    {
      onSuccess(deletedId) {
        if (editingId === deletedId) {
          setEditingId(null);
        }
        notifyTeamSecretMutated(deletedId);
        toast({
          status: 'success',
          title: t('common:delete_success')
        });
        onDeleted?.(deletedId);
        onRefresh();
      }
    }
  );

  const titleColor = sectionTitleFontSize === 'sm' ? 'myGray.900' : 'myGray.700';
  const titleMb = sectionTitleFontSize === 'sm' ? 2.5 : 2;

  return (
    <>
      {/* 1. 我的密钥 */}
      <Box>
        <Flex alignItems={'center'} justifyContent={'space-between'} mb={titleMb}>
          <Box fontSize={sectionTitleFontSize} fontWeight={'600'} color={titleColor}>
            {t('app:my_secret')}
          </Box>
          <Button
            type={'button'}
            size={'xs'}
            variant={'whiteBase'}
            leftIcon={<MyIcon name={'common/addLight'} w={'13px'} />}
            onClick={() => {
              setEditingId(null);
              setIsCreating(true);
            }}
          >
            {t('common:Add')}
          </Button>
        </Flex>

        <VStack align={'stretch'} spacing={2}>
          {isCreating && (
            <InlineSecretForm
              toolId={toolId}
              source={source}
              version={version}
              inputList={inputList}
              onCancel={() => setIsCreating(false)}
              onSaved={(created) => {
                setIsCreating(false);
                onCreated?.(created);
                onRefresh();
              }}
            />
          )}

          {loading ? (
            <Skeleton h={10} borderRadius={'md'} />
          ) : mySecrets.length > 0 ? (
            mySecrets.map((item) =>
              editingId === item.id ? (
                <InlineSecretForm
                  key={item.id}
                  toolId={toolId}
                  source={source}
                  version={version}
                  inputList={inputList}
                  secretId={item.id}
                  onCancel={() => setEditingId(null)}
                  onSaved={(updated) => {
                    setEditingId(null);
                    onUpdated?.(updated);
                    onRefresh();
                  }}
                />
              ) : (
                <ToolSecretCard
                  key={item.id}
                  item={item}
                  isChecked={selectable && isTeamSelected && selectedSecretId === item.id}
                  onSelect={
                    selectable && onSelectSecret ? () => onSelectSecret(item.id) : undefined
                  }
                  actions={
                    <>
                      <IconButton
                        type={'button'}
                        aria-label={t('common:Edit')}
                        icon={<MyIcon name={'edit'} w={'14px'} />}
                        size={'xs'}
                        variant={'ghost'}
                        color={'myGray.600'}
                        _hover={{ color: 'primary.600', bg: 'primary.50' }}
                        onClick={() => {
                          setIsCreating(false);
                          setEditingId(item.id);
                        }}
                      />
                      <IconButton
                        type={'button'}
                        aria-label={t('common:Delete')}
                        icon={<MyIcon name={'delete'} w={'14px'} />}
                        size={'xs'}
                        variant={'ghost'}
                        color={'myGray.600'}
                        isLoading={deleting}
                        _hover={{ color: 'red.600', bg: 'red.50' }}
                        onClick={() =>
                          openConfirm({
                            customContent: t('app:tool_secret_delete_confirm', {
                              name: item.name
                            }),
                            onConfirm: () => handleDelete(item.id)
                          })()
                        }
                      />
                    </>
                  }
                />
              )
            )
          ) : (
            showUnifiedEmptyState && (
              <EmptyTip
                mt={0}
                py={sectionTitleFontSize === 'sm' ? 6 : 4}
                text={t('app:tool_secret_empty_mine')}
              />
            )
          )}
        </VStack>
      </Box>

      {/* 2. 团队密钥（仅商业版且存在共享密钥时展示，只读；缺必填字段置灰不可选） */}
      {visibleTeamSecrets.length > 0 && (
        <Box>
          <Box fontSize={sectionTitleFontSize} fontWeight={'600'} color={titleColor} mb={titleMb}>
            {t('app:team_secret')}
          </Box>
          <VStack align={'stretch'} spacing={2}>
            {visibleTeamSecrets.map((item) => (
              <ToolSecretCard
                key={item.id}
                item={item}
                showOwner
                isChecked={selectable && isTeamSelected && selectedSecretId === item.id}
                onSelect={selectable && onSelectSecret ? () => onSelectSecret(item.id) : undefined}
              />
            ))}
          </VStack>
        </Box>
      )}

      <ConfirmModal />
    </>
  );
};

export default ManagedToolSecretsList;
