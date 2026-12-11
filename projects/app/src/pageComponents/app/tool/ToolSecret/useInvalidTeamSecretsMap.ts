import { useEffect, useMemo, useState } from 'react';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { SystemToolInputConfigParamSchema } from '@fastgpt/global/core/plugin/secret/type';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getPluginToolSecretList } from '@/web/core/plugin/team/api';

const secretMutationListeners = new Set<(secretId?: string) => void>();

/** 通知已挂载的密钥有效性校验 hook：指定密钥已更新或删除，需重新校验失效状态。 */
export const notifyTeamSecretMutated = (secretId?: string): void => {
  const normalizedId = secretId?.trim() ? normalizeEntityId(secretId.trim()) : undefined;
  secretMutationListeners.forEach((listener) => listener(normalizedId));
};

export type BoundTeamSecretTarget = {
  key: string;
  toolId: string;
  source?: string;
  version?: string;
  secretId: string;
};

/** 运行时解析并提取 system_input_config 中绑定的团队托管密钥 secretId。 */
export const getBoundTeamSecretId = (value: unknown): string | undefined => {
  const parsed = SystemToolInputConfigParamSchema.safeParse(value);
  if (!parsed.success || parsed.data.type !== SystemToolSecretInputTypeEnum.team) {
    return undefined;
  }
  const secretId = parsed.data.secretId?.trim();
  return secretId && secretId.length > 0 ? normalizeEntityId(secretId) : undefined;
};

/**
 * 批量校验已绑定团队托管密钥的节点/工具是否失效（已被删除或缺少目标版本必填字段）。
 * 供工作流节点卡片（NodeCard）与已选工具列表（SelectedToolCardList）复用，避免重复请求与判断逻辑。
 */
export const useInvalidTeamSecretsMap = ({
  targets,
  appId
}: {
  targets: readonly BoundTeamSecretTarget[];
  appId?: string;
}): Record<string, boolean> => {
  const [mutationVersion, setMutationVersion] = useState(0);

  const targetSecretIdsKey = useMemo(
    () =>
      Array.from(
        new Set(
          targets
            .map((item) => normalizeEntityId(item.secretId.trim()))
            .filter((id) => id.length > 0)
        )
      ).join('|'),
    [targets]
  );

  useEffect(() => {
    if (!targetSecretIdsKey) return;
    const targetSecretIds = new Set(targetSecretIdsKey.split('|'));
    const onMutated = (mutatedSecretId?: string) => {
      if (!mutatedSecretId || targetSecretIds.has(mutatedSecretId)) {
        setMutationVersion((prev) => prev + 1);
      }
    };
    secretMutationListeners.add(onMutated);
    return () => {
      secretMutationListeners.delete(onMutated);
    };
  }, [targetSecretIdsKey]);

  const checkKey = useMemo(
    () =>
      targets
        .map(
          (item) =>
            `${item.key}:${item.toolId}:${item.source ?? ''}:${item.version ?? ''}:${item.secretId}`
        )
        .join('|'),
    [targets]
  );

  const { data: invalidMap = {} } = useRequest(
    async (): Promise<Record<string, boolean>> => {
      if (targets.length === 0) return {};

      const results = await Promise.all(
        targets.map(async (target) => {
          const normalizedTargetId = normalizeEntityId(target.secretId.trim());
          const res = await getPluginToolSecretList({
            pluginId: target.toolId,
            source: target.source,
            version: target.version,
            appId,
            selectedSecretId: normalizedTargetId
          }).catch(() => null);
          const status = res?.selectedSecretStatus;
          const isInvalid =
            !!status && status.id === normalizedTargetId && (!status.exists || !status.available);
          return [target.key, isInvalid] as const;
        })
      );

      return Object.fromEntries(results);
    },
    {
      manual: false,
      refreshDeps: [checkKey, appId, mutationVersion],
      errorToast: ''
    }
  );

  return invalidMap;
};
