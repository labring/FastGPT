import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import { CheckpointSchema, roundUploadConfigs, roundUploadLimitBatch } from './service';

/**
 * 旧节点仍可能写入小数，全部退出后手动执行。先原子清理系统配置和套餐并固定订阅上界，按 _id 分批原子提交取整结果和断点。
 * 非法值中止本批，修复后从上一批末尾重试。重复扫描整数不改写，0 保留原有继承语义。
 */
export const cleanupLegacyData = async (context: SystemMigrationContext) => {
  const key = 'uploadLimits';
  await context.reportProgress({ key, status: SystemMigrationStatusEnum.running });
  let checkpoint = await context.getCheckpoint(CheckpointSchema);
  if (!checkpoint) {
    await context.assertActive();
    checkpoint = await roundUploadConfigs(context);
  }
  while (checkpoint.lastId !== checkpoint.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();
    checkpoint = await roundUploadLimitBatch(context, checkpoint);
    await context.reportProgress({
      key,
      status: SystemMigrationStatusEnum.running,
      current: checkpoint.scanned
    });
  }
  const { scanned, updated } = checkpoint;
  await context.reportProgress({
    key,
    status: SystemMigrationStatusEnum.succeeded,
    current: scanned,
    total: scanned
  });
  return { scanned, updated };
};
