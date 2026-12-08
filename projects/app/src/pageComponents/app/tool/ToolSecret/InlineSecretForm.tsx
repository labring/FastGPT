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
import { parseToolsetToolId } from '@fastgpt/global/core/app/tool/utils';
import { parseCollaboratorTarget } from '@fastgpt/global/core/plugin/secret/utils';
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
import { ToolSecretPermission } from '@fastgpt/global/support/permission/toolSecret/permission';
import MyIcon from '@fastgpt/web/components/common/Icon';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type InlineSecretCreateDraft = {
  name: string;
  values: Record<string, unknown>;
  collaborators: PluginToolSecretCollaboratorItemType[];
};

const createSecretDraftMap = new Map<string, InlineSecretCreateDraft>();

const getCreateSecretDraftKey = ({
  teamId,
  tmbId,
  toolId,
  source
}: {
  teamId?: string;
  tmbId?: string;
  toolId: string;
  source?: string;
}) => {
  const parentId = parseToolsetToolId(toolId).parentId || toolId;
  const normalizedSource = source?.trim() || 'system';
  return `${teamId ?? ''}:${tmbId ?? ''}:${parentId}:${normalizedSource}`;
};

const isDraftEmpty = (draft: InlineSecretCreateDraft): boolean =>
  draft.name.trim().length === 0 &&
  draft.collaborators.length === 0 &&
  Object.values(draft.values).every((val) => val === undefined || val === null || val === '');

/** 清空新建密钥草稿缓存（主要用于单测隔离）。 */
export const clearInlineSecretCreateDrafts = () => {
  createSecretDraftMap.clear();
};

const COLLABORATOR_DEFAULT_AVATAR_MAP = {
  tmbId: DEFAULT_USER_AVATAR,
  groupId: DEFAULT_TEAM_AVATAR,
  orgId: DEFAULT_ORG_AVATAR
} as const;

const toCollaboratorDetail = (
  item: PluginToolSecretCollaboratorItemType,
  teamId: string
): CollaboratorItemDetailType | null => {
  const parsed = parseCollaboratorTarget(item);
  if (!parsed) return null;

  return {
    teamId,
    permission: new ToolSecretPermission({ role: ReadRoleVal }),
    name: item.name,
    avatar: item.avatar || COLLABORATOR_DEFAULT_AVATAR_MAP[parsed.kind],
    ...parsed.target
  };
};

const fromCollaboratorDetail = (
  item: CollaboratorItemDetailType
): PluginToolSecretCollaboratorItemType | null => {
  const parsed = parseCollaboratorTarget(item);
  if (!parsed) return null;

  return {
    name: item.name,
    avatar: item.avatar,
    ...parsed.target
  };
};

const toCollaboratorTargetKeys = (items: PluginToolSecretCollaboratorItemType[]): string[] =>
  Array.from(
    new Set(
      items
        .map((item) => parseCollaboratorTarget(item))
        .filter((parsed): parsed is NonNullable<typeof parsed> => parsed !== null)
        .map((parsed) => `${parsed.kind}:${parsed.id}`)
    )
  ).sort();

const areStringArraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((val, index) => val === b[index]);

type EditDetailBaseline = {
  name: string;
  collaboratorKeys: string[];
  values: Record<string, unknown>;
  maskedKeys: Record<string, boolean>;
};

const normalizeComparableFieldValue = (val: unknown): string | number | boolean | null => {
  if (val === undefined || val === '' || val === null) return null;
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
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
  const createDraftKey = useMemo(
    () =>
      getCreateSecretDraftKey({
        teamId: userInfo?.team?.teamId,
        tmbId: userInfo?.team?.tmbId,
        toolId,
        source
      }),
    [userInfo?.team?.teamId, userInfo?.team?.tmbId, toolId, source]
  );
  const initialDraft = !isEdit ? createSecretDraftMap.get(createDraftKey) : undefined;

  const [name, setName] = useState(() => initialDraft?.name ?? '');
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    initialDraft ? { ...initialDraft.values } : {}
  );
  const [maskedKeys, setMaskedKeys] = useState<Record<string, boolean>>({});
  const [collaborators, setCollaborators] = useState<PluginToolSecretCollaboratorItemType[]>(() =>
    initialDraft ? [...initialDraft.collaborators] : []
  );
  const collaboratorsRef = useRef<PluginToolSecretCollaboratorItemType[]>(
    initialDraft ? [...initialDraft.collaborators] : []
  );
  const editBaselineRef = useRef<EditDetailBaseline | null>(null);
  const [detailLoadSeq, setDetailLoadSeq] = useState(0);
  const [invalidKeys, setInvalidKeys] = useState<Record<string, boolean>>({});

  const persistCreateDraft = useCallback(
    (nextDraft: InlineSecretCreateDraft) => {
      if (isEdit) return;
      if (isDraftEmpty(nextDraft)) {
        createSecretDraftMap.delete(createDraftKey);
      } else {
        createSecretDraftMap.set(createDraftKey, {
          name: nextDraft.name,
          values: { ...nextDraft.values },
          collaborators: [...nextDraft.collaborators]
        });
      }
    },
    [isEdit, createDraftKey]
  );

  // 新建模式下保存草稿，关闭表单/弹窗后重新打开可恢复上次未保存输入；编辑模式不读写草稿，关闭即丢弃。
  useEffect(() => {
    persistCreateDraft({ name, values, collaborators });
  }, [name, values, collaborators, persistCreateDraft]);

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
        if (!secretId || !detail) {
          editBaselineRef.current = null;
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
        editBaselineRef.current = {
          name: detail.name,
          collaboratorKeys: toCollaboratorTargetKeys(nextCollaborators),
          values: nextValues,
          maskedKeys: nextMasked
        };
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

  const { run: handleSubmit, loading: saving } = useRequest(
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

      const collaboratorTargets = collaborators
        .map((clb) => parseCollaboratorTarget(clb)?.target ?? null)
        .filter((item): item is NonNullable<typeof item> => item !== null);

      if (isEdit && secretId) {
        const baseline = editBaselineRef.current;
        const changedSecretsVal: Record<string, string | number | boolean | null> = {};

        for (const item of inputList) {
          const val = values[item.key];
          const isMasked = !!maskedKeys[item.key];
          const wasMasked = !!baseline?.maskedKeys[item.key];

          if (wasMasked) {
            if (isMasked) continue;
            changedSecretsVal[item.key] = normalizeComparableFieldValue(val);
            continue;
          }

          if (isMasked) {
            changedSecretsVal[item.key] = SystemToolSecretMaskedValue;
            continue;
          }

          const currentNormalized = normalizeComparableFieldValue(val);
          const baselineNormalized = baseline
            ? normalizeComparableFieldValue(baseline.values[item.key])
            : null;
          if (!baseline || currentNormalized !== baselineNormalized) {
            changedSecretsVal[item.key] = currentNormalized;
          }
        }

        const isNameChanged = !baseline || trimmedName !== baseline.name;
        const isCollaboratorsChanged =
          feConfigs?.isPlus &&
          (!baseline ||
            !areStringArraysEqual(
              toCollaboratorTargetKeys(collaborators),
              baseline.collaboratorKeys
            ));

        return updatePluginToolSecret({
          id: secretId,
          version,
          ...(isNameChanged ? { name: trimmedName } : {}),
          ...(isCollaboratorsChanged ? { collaborators: collaboratorTargets } : {}),
          ...(Object.keys(changedSecretsVal).length > 0 ? { secretsVal: changedSecretsVal } : {})
        });
      }

      const payloadSecretsVal: Record<string, string | number | boolean | null> = {};
      for (const item of inputList) {
        const val = values[item.key];
        if (val === undefined || val === '') continue;
        if (
          typeof val === 'string' ||
          typeof val === 'number' ||
          typeof val === 'boolean' ||
          val === null
        ) {
          payloadSecretsVal[item.key] = val;
        }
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
        if (!isEdit) {
          createSecretDraftMap.delete(createDraftKey);
          setName('');
          setValues({});
          collaboratorsRef.current = [];
          setCollaborators([]);
        }
        toast({
          status: 'success',
          title: isEdit ? t('common:update_success') : t('common:create_success')
        });
        onSaved(result);
      }
    }
  );

  if (isEdit && loadingDetail) {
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
