import type { SystemMigrationContext } from '@/migration/registry';
import { SystemMigrationStatusEnum as Status } from '@fastgpt/global/migration/constants';
import { UsageMigrationError } from './convert';
import { checkActiveUsages, collection } from './preflight';
import { checkpointSchema, initialCheckpoint, pageSize, runBatch } from './service';

export const runUsageMigration = async (context: SystemMigrationContext, cleanup: boolean) => {
  let key = cleanup ? 'cleanup' : 'preflight';
  try {
    await context.reportProgress({ key, status: Status.running });
    await context.assertActive();
    const failed = await context.getFailedRecords();
    if (!cleanup) {
      await checkActiveUsages(context, pageSize);
      if (failed.some((record) => record.stageKey === key)) await context.reportFailedRecords([]);
      await context.reportProgress({ key, status: Status.succeeded });
    }
    let state =
      (await context.getCheckpoint(checkpointSchema)) ??
      (await initialCheckpoint(context, cleanup));
    const stages = cleanup ? ['cleanup'] : ['items', 'bills', 'validation'];
    for (key of stages) {
      const current = () =>
        key === 'items'
          ? state.counts.items
          : key === 'bills'
            ? state.counts.scanned
            : key === 'cleanup'
              ? state.counts.cleaned
              : state.checked;
      const active = () =>
        key === 'validation'
          ? state.stage === 'verifyItems' || state.stage === 'verifyBills'
          : state.stage === key;
      if (active())
        await context.reportProgress({ key, status: Status.running, current: current() });
      let batch = 0;
      while (active()) {
        context.signal.throwIfAborted();
        await context.assertActive();
        state = await runBatch(context, state);
        if (++batch % 10 === 0)
          await context.reportProgress({ key, status: Status.running, current: current() });
      }
      if (key === 'cleanup') {
        const left = await collection('usages').findOne(
          { $or: [{ list: { $exists: true } }, { usageListMigration: { $exists: true } }] },
          { projection: { _id: 1 }, readPreference: 'primary' }
        );
        if (left) throw new UsageMigrationError(left._id, 'Unverified embedded list remains');
      }
      if (failed.some((record) => record.stageKey === key)) await context.reportFailedRecords([]);
      await context.reportProgress({
        key,
        status: Status.succeeded,
        current: current(),
        total: current()
      });
    }
    if (state.stage !== 'done') throw new Error('Unexpected usage migration stage');
    return cleanup ? { cleaned: state.counts.cleaned } : state.counts;
  } catch (error) {
    if (!(error instanceof UsageMigrationError)) throw error;
    // 失败批次包含断点在内整体回滚，重试从同一条记录开始，不跳过坏单。
    const failedRecords = [
      { stageKey: key, data: { id: String(error.id) }, reason: { message: error.message } }
    ];
    await context.reportFailedRecords(failedRecords);
    return context.fail({ message: error.message, failedRecords });
  }
};
