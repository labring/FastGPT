import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { isPermissionSyncDataset } from '@fastgpt/global/core/dataset/apiDataset/utils';
import type { ClientSession } from '../../../common/mongo';
import { resolveBridgedDbSession } from '../../../common/mongo/sessionRun';

/**
 * Dataset 级 collection 权限开关读写。
 *
 * 1. `collectionPermissionEnabled`（collection 级自定义权限）：
 *
 * 语义：开关是 collection 级自定义权限的**唯一入口**。
 *  - `false`（默认，含全部存量数据）：读路径短路到 dataset 有效权限，不查询也不依赖任何
 *    collection ACL 行，因此存量数据无需迁移；
 *  - `true`：逐 collection 解析物化快照，由「启用时物化」（enable.ts）保证该 dataset 下每个
 *    collection 都有完整快照。
 *
 * 只有启用/关闭接口（enable.ts）可以改变该字段；其余写路径统一通过
 * `assertDatasetCollectionPermissionEnabled` 做前置断言，禁止任何形式的「隐式开启」——
 * 隐式开启会让关闭态数据被按逐 collection 解析，而关闭态并不保证存在快照行。
 *
 * 2. `apiDatasetServer.permissionSync`（外部权限同步托管）：见 `assertCollectionPermissionEditable`。
 */

/** 读取开关；字段缺失（旧数据）视为关闭。 */
export const getDatasetCollectionPermissionEnabled = async ({
  teamId,
  datasetId,
  tx
}: {
  teamId: string;
  datasetId: string;
  tx?: DbSession;
}): Promise<boolean> => {
  const dataset = await injectRepo(DatasetRepoToken).findCollectionPermissionFlag({
    datasetId: String(datasetId),
    teamId: String(teamId),
    tx
  });

  return dataset?.collectionPermissionEnabled === true;
};

/**
 * 创建权限前读取并锁定开关状态。递增内部版本以触发同一 dataset 上启停事务的写冲突，
 * 确保它们重试时能读到本轮新集合；不能只读取开关或依赖无修改的 update 获取锁。
 * 锁仅覆盖调用方事务，按 dataset 一次获取，不按 collection 查询。
 */
export const lockDatasetCollectionPermissionState = async ({
  teamId,
  datasetId,
  tx
}: {
  teamId: string;
  datasetId: string;
  tx: DbSession;
}): Promise<boolean> => {
  const dataset = await injectRepo(DatasetRepoToken).lockCollectionPermissionFlag({
    datasetId: String(datasetId),
    teamId: String(teamId),
    tx
  });
  if (!dataset) throw DatasetErrEnum.unExist;
  return dataset.collectionPermissionEnabled === true;
};

/** 置位开关。仅允许启用/关闭接口调用，且必须在同一事务会话内完成。 */
export const setDatasetCollectionPermissionEnabled = ({
  datasetId,
  enabled,
  tx
}: {
  datasetId: string;
  enabled: boolean;
  tx: DbSession;
}) =>
  injectRepo(DatasetRepoToken).setCollectionPermissionEnabled({
    datasetId: String(datasetId),
    enabled,
    tx
  });

/**
 * 断言 dataset 已启用 collection 权限。
 *
 * 未启用时以 `DatasetErrEnum.collectionPermissionDisabled` 拒绝，由调用方转换成前端可识别的
 * 「需要开启文件级权限」提示。注意本函数**不提供开启能力**：没有 dataset `manage` 的用户只能
 * 看到提示，开启入口只在启用接口中。
 */
export const assertDatasetCollectionPermissionEnabled = async ({
  teamId,
  datasetId,
  tx
}: {
  teamId: string;
  datasetId: string;
  tx?: DbSession;
}): Promise<void> => {
  const enabled = await getDatasetCollectionPermissionEnabled({ teamId, datasetId, tx });

  if (!enabled) {
    return Promise.reject(DatasetErrEnum.collectionPermissionDisabled);
  }
};

/**
 * 写入口守卫：权限由外部同步托管时，本地不允许修改 collection ACL。
 *
 * 外部每一轮同步都会整份替换 ACL；本地改动要么立刻被抹掉，要么与外部列表产生长期冲突。
 * 因此所有人工写入口（协作者、恢复继承、转移 owner、关闭 collection 权限）都在进入写事务后拒绝。
 *
 * 传 `tx` 时先递增 `collectionPermissionVersion` 再断言：只读查询与开启托管的事务不冲突，
 * 快照读会在开关提交后仍然通过；版本自增制造写冲突，快照过期的一方被 driver 重试后重新断言。
 */
export const assertCollectionPermissionEditable = async ({
  teamId,
  datasetId,
  tx,
  // 过渡期兼容 Pro 存量 ClientSession 调用，WP 3.3a-3 迁净 Pro 后移除。
  session
}: {
  teamId: string;
  datasetId: string;
  tx?: DbSession;
  session?: ClientSession;
}): Promise<void> => {
  const datasetRepo = injectRepo(DatasetRepoToken);
  const activeTx = resolveBridgedDbSession({
    session,
    tx,
    datasource: 'main',
    operationName: 'assertCollectionPermissionEditable'
  });
  const dataset = activeTx
    ? await datasetRepo.bumpCollectionPermissionVersion({
        datasetId: String(datasetId),
        teamId: String(teamId),
        tx: activeTx
      })
    : await datasetRepo.findApiServerById({
        datasetId: String(datasetId),
        teamId: String(teamId)
      });

  if (!dataset) return Promise.reject(DatasetErrEnum.unExist);
  if (isPermissionSyncDataset(dataset.apiDatasetServer)) {
    return Promise.reject(DatasetErrEnum.permissionSyncManaged);
  }
};
