import InputRender from '@/components/core/app/formRender';
import { InputTypeEnum } from '@/components/core/app/formRender/constant';
import { secretInputTypeToInputType } from '@/components/core/app/formRender/utils';
import SecretValueInput from '@/components/common/secret/SecretValueInput';
import CollaboratorContextProvider from '@/components/support/permission/MemberManager/context';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useUserStore } from '@/web/support/user/useUserStore';
import {
  createPluginToolSecret,
  getPluginToolSecretDetail,
  updatePluginToolSecret
} from '@/web/core/plugin/team/api';
import { Box, Button, Flex, Input, Skeleton, VStack } from '@chakra-ui/react';
import {
  DEFAULT_ORG_AVATAR,
  DEFAULT_TEAM_AVATAR,
  DEFAULT_USER_AVATAR
} from '@fastgpt/global/common/system/constants';
import { SystemToolSecretMaskedValue } from '@fastgpt/global/core/app/tool/systemTool/constants';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import type {
  PluginToolSecretCollaboratorItemType,
  PluginToolSecretListItemType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import type {
  CollaboratorItemDetailType,
  UpdateClbPermissionProps
} from '@fastgpt/global/support/permission/collaborator';
import { ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { ToolSecretPermission } from '@fastgpt/global/support/permission/toolSecret/controller';
import MyIcon from '@fastgpt/web/components/common/Icon';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import React, { useCallback, useMemo, useRef, useState } from 'react';

const toCollaboratorDetail = (
  item: PluginToolSecretCollaboratorItemType,
  teamId: string
): CollaboratorItemDetailType | null => {
  const permission = new ToolSecretPermission({ role: ReadRoleVal });
  const base = {
    teamId,
    permission,
    name: item.name,
    avatar:
      item.avatar ||
      (item.orgId ? DEFAULT_ORG_AVATAR : item.groupId ? DEFAULT_TEAM_AVATAR : DEFAULT_USER_AVATAR)
  };
  if (item.tmbId) return { ...base, tmbId: item.tmbId };
  if (item.groupId) return { ...base, groupId: item.groupId };
  if (item.orgId) return { ...base, orgId: item.orgId };
  return null;
};

const fromCollaboratorDetail = (
  item: CollaboratorItemDetailType
): PluginToolSecretCollaboratorItemType | null => {
  const base = {
    name: item.name,
    avatar: item.avatar
  };
  if (item.tmbId) return { ...base, tmbId: item.tmbId };
  if (item.groupId) return { ...base, groupId: item.groupId };
  if (item.orgId) return { ...base, orgId: item.orgId };
  return null;
};

export type InlineSecretFormProps = {
  toolId: string;
  source?: string;
  version?: string;
  inputList: InputConfigType[];
  /** 传入 secretId 表示编辑已有密钥，不传表示新建。 */
  secretId?: string;
  onCancel: () => void;
  onSaved: (item: PluginToolSecretListItemType) => void;
};

/**
 * 内联新建 / 编辑工具密钥表单卡片（非嵌套 form，可安全嵌入管理弹窗与编排选择弹窗）。
 */
const InlineSecretForm = ({
  toolId,
  source,
  version,
  inputList,
  secretId,
  onCancel,
  onSaved
}: InlineSecretFormProps) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { feConfigs } = useSystemStore();
  const { userInfo } = useUserStore();
  const isEdit = !!secretId;

  const [name, setName] = useState('');
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [maskedKeys, setMaskedKeys] = useState<Record<string, boolean>>({});
  const [collaborators, setCollaborators] = useState<PluginToolSecretCollaboratorItemType[]>([]);
  const collaboratorsRef = useRef<PluginToolSecretCollaboratorItemType[]>([]);
  const [detailLoadSeq, setDetailLoadSeq] = useState(0);
  const [invalidKeys, setInvalidKeys] = useState<Record<string, boolean>>({});

  const ownerPermission = useMemo(() => new ToolSecretPermission({ isOwner: true }), []);

  const handleGetCollaboratorList = useCallback(async () => {
    const teamId = userInfo?.team?.teamId ?? '';
    return {
      clbs: collaboratorsRef.current
        .map((item) => toCollaboratorDetail(item, teamId))
        .filter((item): item is CollaboratorItemDetailType => item !== null)
    };
  }, [userInfo?.team?.teamId]);

  const handleUpdateCollaborators = useCallback(
    async (
      _props: UpdateClbPermissionProps,
      collaboratorDetails?: CollaboratorItemDetailType[]
    ) => {
      const next = (collaboratorDetails ?? [])
        .map(fromCollaboratorDetail)
        .filter((item): item is PluginToolSecretCollaboratorItemType => item !== null);
      collaboratorsRef.current = next;
      setCollaborators(next);
    },
    []
  );

  const { loading: loadingDetail } = useRequest(
    async () => {
      if (!secretId) return null;
      return getPluginToolSecretDetail({ id: secretId, version });
    },
    {
      manual: false,
      refreshDeps: [secretId, version],
      onSuccess(detail) {
        if (!detail) {
          setName('');
          setValues({});
          setMaskedKeys({});
          collaboratorsRef.current = [];
          setCollaborators([]);
          setDetailLoadSeq((seq) => seq + 1);
          setInvalidKeys({});
          return;
        }
        setName(detail.name);
        const nextCollaborators = detail.collaborators || [];
        collaboratorsRef.current = nextCollaborators;
        setCollaborators(nextCollaborators);
        setDetailLoadSeq((seq) => seq + 1);

        const nextValues: Record<string, unknown> = {};
        const nextMasked: Record<string, boolean> = {};
        for (const [key, val] of Object.entries(detail.secretsVal || {})) {
          if (val === SystemToolSecretMaskedValue) {
            nextMasked[key] = true;
            nextValues[key] = SystemToolSecretMaskedValue;
          } else {
            nextValues[key] = val;
          }
        }
        setValues(nextValues);
        setMaskedKeys(nextMasked);
      }
    }
  );

  const handleFieldChange = (key: string, nextVal: unknown) => {
    setValues((prev) => ({ ...prev, [key]: nextVal }));
    setMaskedKeys((prev) => {
      if (!prev[key]) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    setInvalidKeys((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
  };

  const { runAsync: handleSubmit, loading: saving } = useRequest(
    async () => {
      const trimmedName = name.trim();
      const nextInvalid: Record<string, boolean> = {};
      if (!trimmedName) {
        nextInvalid.__name = true;
      }

      for (const item of inputList) {
        if (!item.required) continue;
        const val = values[item.key];
        const isConfigured =
          maskedKeys[item.key] || (val !== undefined && val !== null && val !== '');
        if (!isConfigured) {
          nextInvalid[item.key] = true;
        }
      }

      if (Object.keys(nextInvalid).length > 0) {
        setInvalidKeys(nextInvalid);
        return null;
      }

      const payloadSecretsVal: Record<string, string | number | boolean | null> = {};
      for (const item of inputList) {
        const val = values[item.key];
        if (maskedKeys[item.key]) {
          payloadSecretsVal[item.key] = SystemToolSecretMaskedValue;
        } else if (val === undefined || val === '') {
          if (isEdit) {
            payloadSecretsVal[item.key] = null;
          }
        } else if (
          typeof val === 'string' ||
          typeof val === 'number' ||
          typeof val === 'boolean' ||
          val === null
        ) {
          payloadSecretsVal[item.key] = val;
        }
      }

      const collaboratorTargets = collaborators
        .map((clb) =>
          clb.tmbId
            ? { tmbId: clb.tmbId }
            : clb.groupId
              ? { groupId: clb.groupId }
              : clb.orgId
                ? { orgId: clb.orgId }
                : null
        )
        .filter((item): item is NonNullable<typeof item> => item !== null);

      if (isEdit && secretId) {
        return updatePluginToolSecret({
          id: secretId,
          version,
          name: trimmedName,
          collaborators: feConfigs?.isPlus ? collaboratorTargets : undefined,
          secretsVal: payloadSecretsVal
        });
      }

      return createPluginToolSecret({
        toolId,
        source,
        version,
        name: trimmedName,
        collaborators: feConfigs?.isPlus ? collaboratorTargets : [],
        secretsVal: payloadSecretsVal
      });
    },
    {
      onSuccess(result) {
        if (!result) return;
        toast({
          status: 'success',
          title: isEdit ? t('common:update_success') : t('common:create_success')
        });
        onSaved(result);
      }
    }
  );

  if (loadingDetail) {
    return (
      <Box
        p={4}
        borderRadius={'md'}
        border={'1px solid'}
        borderColor={'primary.300'}
        bg={'myGray.25'}
      >
        <VStack align={'stretch'} spacing={3}>
          <Skeleton h={8} borderRadius={'sm'} />
          <Skeleton h={9} borderRadius={'sm'} />
          <Skeleton h={9} borderRadius={'sm'} />
        </VStack>
      </Box>
    );
  }

  return (
    <Box
      p={4}
      borderRadius={'md'}
      border={'1px solid'}
      borderColor={'primary.300'}
      bg={'white'}
      boxShadow={'xs'}
    >
      <VStack align={'stretch'} spacing={3.5}>
        {/* 密钥名称 */}
        <Box>
          <FormLabel required mb={1} fontSize={'xs'} color={'myGray.700'}>
            {t('app:tool_secret_name')}
          </FormLabel>
          <Input
            maxLength={64}
            placeholder={t('app:tool_secret_name_placeholder')}
            value={name}
            isInvalid={!!invalidKeys.__name}
            onChange={(e) => {
              setName(e.target.value);
              if (invalidKeys.__name) {
                setInvalidKeys((prev) => ({ ...prev, __name: false }));
              }
            }}
          />
        </Box>

        {/* 密钥值字段 */}
        {inputList.length > 0 && (
          <Box>
            <FormLabel mb={1.5} fontSize={'xs'} color={'myGray.700'}>
              {t('app:tool_secret_values')}
            </FormLabel>
            <VStack align={'stretch'} spacing={3}>
              {inputList.map((item) => {
                const rawVal = values[item.key];
                const isMasked = !!maskedKeys[item.key];
                const isInvalid = !!invalidKeys[item.key];
                const fieldLabel = item.label;

                return (
                  <Box key={item.key}>
                    <Flex alignItems={'center'} mb={1}>
                      <FormLabel required={item.required} fontSize={'xs'} color={'myGray.600'}>
                        {fieldLabel}
                      </FormLabel>
                      {item.description && <QuestionTip label={item.description} />}
                    </Flex>

                    {item.inputType === 'secret' ? (
                      <SecretValueInput
                        placeholder={item.placeholder ?? fieldLabel}
                        value={isMasked ? '' : String(rawVal ?? '')}
                        isConfigured={isMasked}
                        isRequired={Boolean(item.required)}
                        isInvalid={isInvalid}
                        onChange={(next) => handleFieldChange(item.key, next)}
                      />
                    ) : item.inputType === 'input' ? (
                      <Input
                        value={String(rawVal ?? '')}
                        placeholder={item.placeholder ?? fieldLabel}
                        isInvalid={isInvalid}
                        onChange={(e) => handleFieldChange(item.key, e.target.value)}
                      />
                    ) : (
                      <InputRender
                        inputType={secretInputTypeToInputType(item.inputType)}
                        value={
                          secretInputTypeToInputType(item.inputType) === InputTypeEnum.switch
                            ? Boolean(rawVal)
                            : rawVal
                        }
                        onChange={(next) => handleFieldChange(item.key, next)}
                        placeholder={
                          item.inputType === 'numberInput'
                            ? (item.placeholder ?? fieldLabel)
                            : fieldLabel
                        }
                        list={item.list}
                        isInvalid={isInvalid}
                      />
                    )}
                  </Box>
                );
              })}
            </VStack>
          </Box>
        )}

        {/* 团队共享（商业版多成员团队） */}
        {feConfigs?.isPlus && (
          <Box>
            <CollaboratorContextProvider
              defaultRole={ReadRoleVal}
              permission={ownerPermission}
              onGetCollaboratorList={handleGetCollaboratorList}
              onUpdateCollaborators={handleUpdateCollaborators}
              refreshDeps={[secretId, detailLoadSeq]}
              confirmSuccessToast={null}
            >
              {({ MemberListCard, onOpenManageModal }) => (
                <>
                  <Flex
                    alignItems={'center'}
                    flexDirection={'row'}
                    justifyContent={'space-between'}
                    w={'full'}
                  >
                    <FormLabel fontSize={'xs'} color={'myGray.700'}>
                      {t('app:tool_secret_team_share')}
                    </FormLabel>
                    <Button
                      type="button"
                      size={'sm'}
                      variant={'whitePrimary'}
                      leftIcon={<MyIcon w={'4'} name={'common/settingLight'} />}
                      onClick={onOpenManageModal}
                    >
                      {t('common:permission.Manage')}
                    </Button>
                  </Flex>
                  <MemberListCard mt={2} p={1.5} bg={'myGray.100'} borderRadius={'md'} />
                </>
              )}
            </CollaboratorContextProvider>
          </Box>
        )}

        {/* 操作栏 */}
        <Flex justifyContent={'flex-end'} gap={2} pt={1}>
          <Button type="button" size={'sm'} variant={'whiteBase'} onClick={onCancel}>
            {t('common:Cancel')}
          </Button>
          <Button
            type="button"
            size={'sm'}
            variant={'primary'}
            isLoading={saving}
            onClick={() => handleSubmit()}
          >
            {t('common:Save')}
          </Button>
        </Flex>
      </VStack>
    </Box>
  );
};

export default InlineSecretForm;
