import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  lockDatasetCollectionForChunkWrite,
  lockDatasetForIndexWrite
} from '@fastgpt/service/core/dataset/training/orchestration';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { documentIndexTrainingModes } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { VectorTaskRepoToken } from '@fastgpt/dal/db/repos/vectorTask/repo';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetDataDocumentTrainingStatusByMode,
  isDatasetDataDocumentTrainingStatus,
  isDatasetDataModelRebuild,
  isDatasetDataSynonymRebuild
} from '@fastgpt/global/core/dataset/data/utils';
import { isMediaCollectionType } from '@fastgpt/global/core/dataset/utils';
import { isDatasetTrainingPausedStatus } from '@fastgpt/global/core/dataset/training/utils';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { persistChunkImageReferences } from '@fastgpt/service/core/dataset/data/inlineImages/entity';
import {
  cleanupDatasetParseChunksByRun,
  scheduleParseRawTextDeletion
} from '@fastgpt/service/core/dataset/training/mongo/progress';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import {
  enqueueDatasetTrainingBatch,
  resumeUnpaidDatasetTraining,
  settleDatasetTrainingRoundAfterWrite
} from '@fastgpt/service/core/dataset/training/runtime';
import { deleteDatasetData } from '@/service/core/dataset/data/data';

const logger = getLogger(LogCategories.MODULE.DATASET.TRAINING);

type TrainingScope = { teamId: string; datasetId: string; collectionId: string };

/** 通过公开的任务 ID 查询文档队列工作项。已完成的索引属于普通数据。 */
export const findDocumentTrainingTask = async (id: string, scope?: TrainingScope) => {
  const [data, qa, parse] = await Promise.all([
    injectRepo(DatasetDataRepoToken).findTrainingTaskById({
      id: String(id),
      ...(scope
        ? {
            scope: {
              teamId: String(scope.teamId),
              datasetId: String(scope.datasetId),
              collectionId: String(scope.collectionId)
            }
          }
        : {})
    }),
    datasetQaTrainingService.findById({
      id: String(id),
      scope: scope
        ? {
            teamId: String(scope.teamId),
            datasetId: String(scope.datasetId),
            collectionId: String(scope.collectionId)
          }
        : undefined
    }),
    !scope || scope.collectionId.toLowerCase() === id.toLowerCase()
      ? injectRepo(DatasetCollectionRepoToken).findTrainingParseTaskById({
          id: String(id),
          ...(scope
            ? {
                scope: {
                  teamId: String(scope.teamId),
                  datasetId: String(scope.datasetId),
                  collectionId: String(scope.collectionId)
                }
              }
            : {})
        })
      : undefined
  ]);
  if (data?.indexStatus) {
    if (
      isDatasetDataModelRebuild(data.indexStatus) ||
      data.indexStatus === DatasetDataIndexStatusEnum.rebuildIndexFailed
    ) {
      return { ...data, mode: TrainingModeEnum.rebuildIndex as const };
    }
    if (
      isDatasetDataSynonymRebuild(data.indexStatus) ||
      data.indexStatus === DatasetDataIndexStatusEnum.rebuildSynonymFailed
    ) {
      return { ...data, mode: TrainingModeEnum.rebuildSynonym as const };
    }
    const mode = documentIndexTrainingModes.find(
      (mode) => datasetDataDocumentTrainingStatusByMode[mode] === data.indexStatus
    );
    if (mode) return { ...data, mode };
  }
  if (qa) return { ...qa, mode: TrainingModeEnum.qa as const, a: undefined, imageId: undefined };
  if (parse) {
    return {
      _id: parse._id,
      collectionId: parse._id,
      teamId: parse.teamId,
      datasetId: parse.datasetId,
      mode: TrainingModeEnum.parse as const,
      q: undefined,
      a: undefined,
      imageId: undefined
    };
  }
};

type RetryDocumentTrainingWork = {
  scope: TrainingScope;
  taskId?: string;
  edit?: { q?: string; a?: string; chunkIndex?: number };
  imageUploadKeys?: string[];
};

/** 重试沿用当前文档账单；集合版本写入防止和最后一个任务的收尾交错。 */
const retryDocumentTrainingItems = async ({
  scope,
  taskId,
  edit,
  imageUploadKeys
}: RetryDocumentTrainingWork) => {
  const { collectionId, teamId, datasetId } = scope;
  const editFields = taskId && edit && Object.keys(edit).length > 0 ? edit : undefined;
  return runInTransaction(
    async (tx) => {
      await lockDatasetForIndexWrite({ teamId, datasetId }, tx);
      const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
      const collection = await datasetCollectionRepo.lockTrainingForRetry({
        teamId: String(teamId),
        datasetId: String(datasetId),
        collectionId: String(collectionId),
        // 非编辑重试仅处理已恢复为 active 的轮次，避免清空仍暂停集合的业务报错。
        allowPaused: Boolean(editFields),
        tx
      });
      if (!collection?.training) return false;
      // 同步原地替换待清空窗口（clearBeforePromote=true）禁止在异常列表编辑历史失败分块，避免写入成功后被清旧抹除；
      // 无编辑的重试（含失败态 parse 恢复重试）仍正常放行。
      if (editFields && collection.training.parse?.clearBeforePromote) {
        throw new ApiHttpError(409, 'Collection is currently syncing, please retry later');
      }

      // 带 parseRunId 的失败态代表已提交批次发生完整性损坏，严禁原地重试以免重复写入已转正数据。
      const retryParse =
        (!taskId || taskId.toLowerCase() === collectionId.toLowerCase()) &&
        collection.training.parse?.status === 'error' &&
        !collection.training.parse.parseRunId;
      if (retryParse) {
        await datasetCollectionRepo.retryTrainingParse({
          teamId: String(teamId),
          datasetId: String(datasetId),
          collectionId: String(collectionId),
          tx
        });
      }

      const datasetDataRepo = injectRepo(DatasetDataRepoToken);
      // 额度暂停时异常列表也包含尚未执行的分块和 QA；以事务内的暂停状态决定是否接受编辑。
      const editingWhilePaused =
        !!editFields && isDatasetTrainingPausedStatus(collection.training.status);
      // 表单「确认」会把当前 q 原样提交（editFields.q 总是存在）：只有内容真的变了才清系统页码，
      // 原样确认 / 只改序号都必须保留原有定位。
      let editableSnapshot: { q: string; a?: string } | undefined;
      if (
        editFields &&
        (editFields.q !== undefined || editFields.a !== undefined || imageUploadKeys?.length)
      ) {
        // 同一 Mongo ClientSession 事务内不并发发起查询，避免触发事务号冲突。
        const currentData = await datasetDataRepo.findEditableTrainingItem({
          teamId: String(teamId),
          datasetId: String(datasetId),
          collectionId: String(collectionId),
          taskId: String(taskId!),
          onlyWithError: !editingWhilePaused,
          tx
        });
        const current =
          currentData ??
          (await datasetQaTrainingService.findOneEditable({
            teamId: String(teamId),
            datasetId: String(datasetId),
            collectionId: String(collectionId),
            taskId: String(taskId!),
            includeActive: editingWhilePaused,
            tx
          }));
        if (current) {
          const snapshot = current as { q?: string; a?: string };
          editableSnapshot = {
            q: snapshot.q ?? '',
            ...(snapshot.a !== undefined ? { a: snapshot.a } : {})
          };
          await persistChunkImageReferences({
            teamId: String(teamId),
            datasetId: String(datasetId),
            collectionId: String(collectionId),
            data: [{ ...current, ...editFields }],
            imageUploadKeys,
            tx
          });
        }
      }
      // QA 分支只写 q / chunkIndex（不写 a）：QA 是否清页码只看 q 是否真的变了；
      // 普通 / 图片分块写 q 和 a，任一实际变化才清。
      const qChanged =
        !!editFields &&
        !!editableSnapshot &&
        editFields.q !== undefined &&
        editFields.q !== editableSnapshot.q;
      const dataContentChanged =
        !!editFields &&
        !!editableSnapshot &&
        (qChanged ||
          (editFields.a !== undefined && editFields.a !== (editableSnapshot.a ?? '')));
      const suppliedImageTextCount = editFields?.q
        ? await datasetDataRepo.advanceImageParseWithEdit({
            teamId: String(teamId),
            datasetId: String(datasetId),
            collectionId: String(collectionId),
            taskId: String(taskId!),
            onlyWithError: !editingWhilePaused,
            edit: editFields,
            clearPageRange: dataContentChanged,
            nextStatus: collection.autoIndexes
              ? DatasetDataIndexStageEnum.auto
              : DatasetDataIndexStageEnum.index,
            tx
          })
        : 0;
      const dataModifiedCount = await (async () => {
        // 补充图片正文时已保存编辑字段并推进阶段，直接沿用这次写入结果。
        if (suppliedImageTextCount > 0) return suppliedImageTextCount;

        if (editFields) {
          return datasetDataRepo.retryEditableDocumentTrainingItems({
            teamId: String(teamId),
            datasetId: String(datasetId),
            collectionId: String(collectionId),
            taskId: String(taskId!),
            onlyWithError: !editingWhilePaused,
            edit: editFields,
            clearPageRange: dataContentChanged,
            tx
          });
        }

        return datasetDataRepo.retryFailedTrainingItems({
          teamId: String(teamId),
          datasetId: String(datasetId),
          collectionId: String(collectionId),
          ...(taskId !== undefined ? { taskId: String(taskId) } : {}),
          tx
        });
      })();
      const qaMatchedCount = await datasetQaTrainingService.retryMany({
        teamId: String(teamId),
        datasetId: String(datasetId),
        collectionId: String(collectionId),
        ...(taskId !== undefined && { taskId: String(taskId) }),
        includeActive: editingWhilePaused,
        ...(editFields && {
          edit: {
            ...(editFields.q !== undefined && { q: editFields.q }),
            ...(editFields.chunkIndex !== undefined && { chunkIndex: editFields.chunkIndex })
          },
          clearPageRange: qChanged
        }),
        tx
      });
      return retryParse || dataModifiedCount > 0 || qaMatchedCount > 0;
    },
    withMongoCommitTimeout([
      DatasetRepoToken,
      DatasetCollectionRepoToken,
      DatasetDataRepoToken,
      DatasetQaTrainingRepoToken,
      S3TtlRepoToken
    ])
  );
};

export const retryDocumentTrainingWork = async (input: RetryDocumentTrainingWork) => {
  const { teamId, collectionId } = input.scope;
  const hasEdit = Boolean(input.taskId && input.edit && Object.keys(input.edit).length > 0);
  if (hasEdit) {
    // 暂停态允许保存单条编辑内容，额度正常时再补投队列。
    const modified = await retryDocumentTrainingItems(input);
    const blockedStatuses = await resumeUnpaidDatasetTraining(input.scope);
    if (modified && !blockedStatuses?.length) {
      await enqueueDatasetTrainingBatch({ teamId, collectionIds: [collectionId] });
    }
    return;
  }

  // 非编辑重试先确认额度，团队仍受限时保留暂停态与原业务报错不被清空。
  if ((await resumeUnpaidDatasetTraining(input.scope))?.length) return;
  if (await retryDocumentTrainingItems(input)) {
    await enqueueDatasetTrainingBatch({ teamId, collectionIds: [collectionId] });
  }
};

/** 知识库批量重试按文档执行，避免把不同轮次和账单合并到同一个事务。 */
export const retryDatasetDocumentTrainingWork = async ({
  teamId,
  datasetId,
  collectionIds
}: Omit<TrainingScope, 'collectionId'> & { collectionIds?: string[] }) => {
  if (collectionIds !== undefined && collectionIds.length === 0) return;
  // 混合暂停原因时先按各自配额唤醒已恢复的集合，再仅对 active 集合重试显式失败项，仍受限集合保持暂停。
  await resumeUnpaidDatasetTraining({ teamId, datasetId, collectionIds });

  const activeCollectionIds = injectRepo(DatasetCollectionRepoToken).iterateActiveTrainingIds({
    teamId: String(teamId),
    datasetId: String(datasetId),
    ...(collectionIds !== undefined ? { collectionIds: collectionIds.map(String) } : {})
  });
  const enqueueIds: string[] = [];
  for await (const collectionId of activeCollectionIds) {
    if (await retryDocumentTrainingItems({ scope: { teamId, datasetId, collectionId } })) {
      enqueueIds.push(collectionId);
    }
  }
  await enqueueDatasetTrainingBatch({ teamId, collectionIds: enqueueIds });
};

/** 取消一项文档工作并使当前 Job 失去提交权，首次索引或音视频集合取消时仍保留分块。 */
const executeCancelDocumentTrainingTask = async (
  {
    scope,
    taskId,
    collectionType
  }: { scope: TrainingScope; taskId: string; collectionType?: string },
  tx: DbSession
): Promise<boolean> => {
  const { teamId, datasetId, collectionId } = scope;
  const cancelParse = taskId.toLowerCase() === collectionId.toLowerCase();
  const datasetDataRepo = injectRepo(DatasetDataRepoToken);
  const cancelIndex = cancelParse
    ? null
    : await datasetDataRepo.findTrainingTaskById({
        id: String(taskId),
        scope: {
          teamId: String(teamId),
          datasetId: String(datasetId),
          collectionId: String(collectionId)
        },
        tx
      });
  const cancelledIndexErrorMsg = 'Training task deleted';
  const isInitialIndex = isDatasetDataDocumentTrainingStatus(cancelIndex?.indexStatus);
  const shouldPreserveChunk = isInitialIndex || isMediaCollectionType(collectionType);

  if (
    !cancelParse &&
    !cancelIndex &&
    !(await datasetQaTrainingService.exists({
      id: String(taskId),
      teamId: String(teamId),
      datasetId: String(datasetId),
      collectionId: String(collectionId),
      tx
    }))
  ) {
    return false;
  }

  // 排除重复取消后再加锁，以免刷新文档时间。取消解析仍允许退出同步清旧窗口。
  if (cancelParse) {
    await lockDatasetForIndexWrite({ teamId, datasetId }, tx);
  } else {
    await lockDatasetCollectionForChunkWrite({ ...scope, tx });
  }
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const parseAdmission = cancelParse
    ? await datasetCollectionRepo.findTrainingAdmissionById({
        id: String(collectionId),
        teamId: String(teamId),
        datasetId: String(datasetId),
        tx
      })
    : null;

  const updated = await datasetCollectionRepo.cancelTrainingTask({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId: String(collectionId),
    cancelParse,
    tx
  });
  if (!updated) return false;

  if (cancelParse) {
    await scheduleParseRawTextDeletion({
      key: parseAdmission?.training?.parse?.rawTextS3Key,
      fileId: parseAdmission?.fileId,
      datasetId: String(datasetId),
      tx
    });
    const cancelledParseRunId = parseAdmission?.training?.parse?.parseRunId;
    if (cancelledParseRunId) {
      tx.afterCommit(() => {
        // 仅按被取消的 parseRunId 清理暂存分块，避免取消后立即触发的新同步批次被整集合清理误删。
        void cleanupDatasetParseChunksByRun({
          teamId: String(teamId),
          datasetId: String(datasetId),
          collectionId: String(collectionId),
          parseRunId: cancelledParseRunId
        }).catch((error) => {
          logger.warn('Failed to cleanup cancelled staged parse chunks', {
            collectionId,
            parseRunId: cancelledParseRunId,
            error
          });
        });
      });
    }
  }

  if (cancelIndex) {
    if (shouldPreserveChunk) {
      // 首次索引或音视频分块取消后退出工作阶段并保留分块，避免在错误列表重现或被物理误删。
      await datasetDataRepo.markCancelledInitialTrainingError({
        teamId: String(teamId),
        datasetId: String(datasetId),
        collectionId: String(collectionId),
        id: String(taskId),
        errorMsg: cancelledIndexErrorMsg,
        tx
      });
    } else {
      await deleteDatasetData({ ...cancelIndex, id: cancelIndex._id }, tx);
    }
  } else if (!cancelParse) {
    await datasetQaTrainingService.deleteOne({
      id: String(taskId),
      teamId: String(teamId),
      datasetId: String(datasetId),
      collectionId: String(collectionId),
      tx
    });
  }
  await settleDatasetTrainingRoundAfterWrite(scope, tx);
  return true;
};

/** 取消一项文档工作并使当前 Job 失去提交权，首次索引或音视频集合取消时仍保留分块。 */
export const cancelDocumentTrainingTask = async (
  {
    scope,
    taskId,
    collectionType
  }: { scope: TrainingScope; taskId: string; collectionType?: string },
  tx?: DbSession
): Promise<boolean> => {
  if (tx) {
    return executeCancelDocumentTrainingTask({ scope, taskId, collectionType }, tx);
  }
  const { collectionId } = scope;
  const cancelParse = taskId.toLowerCase() === collectionId.toLowerCase();
  return runInTransaction(
    (activeTx) => executeCancelDocumentTrainingTask({ scope, taskId, collectionType }, activeTx),
    {
      repos: [
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        DatasetDataRepoToken,
        DatasetQaTrainingRepoToken,
        ...(cancelParse ? [] : [VectorTaskRepoToken]),
        S3TtlRepoToken
      ]
    }
  );
};
