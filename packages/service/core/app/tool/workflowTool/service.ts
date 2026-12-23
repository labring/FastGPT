import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  getWorkflowToolInputsFromStoreNodes,
  getWorkflowToolUnsupportedInputTypes
} from '@fastgpt/global/core/app/tool/workflowTool/utils';
import { getAppLatestVersion } from '../../version/controller';
import { createUnpublishedWorkflowToolError } from './utils';

const unsupportedInputMessage = '系统工具暂不支持关联包含文件、知识库、模型或外部动态输入的工作流';

/**
 * 校验工作流是否可以关联为系统工具。
 * 关联使用最新已发布版本（publishedVersionId，否则最新 isPublish）。
 * 内部变量会保留在 JSON Schema 中供 runtime 恢复默认值，并在模型与外部参数边界过滤，
 * 因此不属于这里的禁止类型。
 */
export const validateSystemToolWorkflowAssociation = async (appId: string) => {
  const app = await injectRepo(AppRepoToken).findById({ id: appId });
  if (!app) {
    throw new UserError('Workflow app not found');
  }

  const { versionId, nodes } = await getAppLatestVersion(appId, app);
  // 无正式版本时可能回退到历史工作流，不能据此创建新关联。
  if (!versionId) throw createUnpublishedWorkflowToolError();

  const unsupportedInputTypes = getWorkflowToolUnsupportedInputTypes(
    getWorkflowToolInputsFromStoreNodes(nodes)
  );

  if (unsupportedInputTypes.length > 0) {
    throw new UserError(unsupportedInputMessage);
  }
};
