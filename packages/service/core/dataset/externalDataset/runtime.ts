import { UserConfigError } from '@fastgpt/global/common/error/utils';
import type { LangEnum } from '@fastgpt/global/common/i18n/type';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { ExternalDatasetDetailType } from '@fastgpt/global/sdk/fastgpt-plugin';
import { getExternalDatasetPluginDetail } from '../../../thirdProvider/fastgptPlugin/externalDataset';

export const DEFAULT_EXTERNAL_DATASET_TIMEOUT_MS = 30_000;

/**
 * 拉取激活态外部知识库插件详情，缺失或停用时统一转为可读的 `UserConfigError`。
 * 在数据库事务外调用以避免事务内发起远端网络请求。
 */
export const resolveActiveExternalDatasetPluginDetail = async ({
  pluginId,
  source = 'system',
  lang
}: {
  pluginId: string;
  source?: string;
  lang?: `${LangEnum}`;
}): Promise<ExternalDatasetDetailType> => {
  const normalizedPluginId = pluginId.trim();
  if (!normalizedPluginId) {
    throw new UserConfigError(
      'External dataset pluginId is required',
      i18nT('dataset:external_dataset_plugin_required')
    );
  }

  try {
    return await getExternalDatasetPluginDetail({
      pluginId: normalizedPluginId,
      source: source.trim() || 'system',
      lang,
      fallbackLatestVersion: true
    });
  } catch (err) {
    throw new UserConfigError(
      `External dataset plugin "${normalizedPluginId}" is unavailable: ${err instanceof Error ? err.message : String(err)}`,
      i18nT('dataset:external_dataset_plugin_unavailable')
    );
  }
};

/** 构造外部知识库控制面与检索调用共享的 `systemVar`。 */
export const buildExternalDatasetSystemVar = ({
  teamId,
  tmbId,
  appName = 'dataset'
}: {
  teamId: string;
  tmbId?: string;
  appName?: string;
}) => ({
  app: { id: teamId, name: appName },
  chat: { chatId: tmbId || teamId, uid: tmbId || teamId },
  invokeToken: '',
  time: new Date().toISOString()
});
