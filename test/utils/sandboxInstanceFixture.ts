import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type { SandboxInstanceDTO } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { connectionMongo, type Types } from '@fastgpt/service/common/mongo';

export const SANDBOX_INSTANCE_COLLECTION_NAME = 'agent_sandbox_instances_v3' as const;

export type SandboxInstanceRawDoc = { _id?: Types.ObjectId } & Record<string, unknown>;

/** 获取 `agent_sandbox_instances_v3` 原始 MongoDB 集合句柄，仅供测试构造历史脏数据、直插夹具或清理。 */
export const getSandboxInstanceCollection = () =>
  connectionMongo.connection.collection<SandboxInstanceRawDoc>(SANDBOX_INSTANCE_COLLECTION_NAME);

/** 通过 DAL 仓储按逻辑 `sandboxId` 读取单条 v3 沙盒记录。 */
export const findSandboxInstanceBySandboxId = (
  sandboxId: string
): Promise<SandboxInstanceDTO | null> =>
  injectRepo(SandboxInstanceRepoToken).findBySandboxId({ sandboxId });

/** 触发测试环境 `agent_sandbox_instances_v3` 懒绑定与托管索引就绪，供直插原始文档的用例在 `beforeAll` 调用。 */
export const ensureSandboxInstanceTestIndexes = async (): Promise<void> => {
  await injectRepo(SandboxInstanceRepoToken).existsBySandboxId({
    sandboxId: '__dal_sandbox_index_init__'
  });
};
