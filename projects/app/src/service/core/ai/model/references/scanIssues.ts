import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { ModelIssueScanData } from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import {
  AppReplaceableModelTypeSchema,
  datasetModelSlotValues,
  type AppModelIssue,
  type DatasetModelIssue
} from '@fastgpt/global/core/ai/model/issue';
import { datasetModelSlots } from '@fastgpt/global/core/dataset/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import {
  findTeamDisabledSystemModels,
  getStaticModelReference,
  resolveEffectiveModelStatus
} from '@fastgpt/service/core/ai/model/issue';
import { getAppResourceModelIds } from '@fastgpt/service/core/app/resource/utils';
import {
  findPublishedVersionModelResources,
} from '@fastgpt/service/core/app/resourceLookup';

const logger = getLogger(LogCategories.INFRA.QUEUE);
const PAGE_SIZE = 500;
const WRITE_CONCURRENCY = 8;
const MAX_APP_UPDATE_ATTEMPTS = 3;

/** 每轮读取权威终态。若标记可能在启用期间被清除，以当前引用重新发现异常。 */
export const scanModelIssues = async (
  { changes, ...scope }: ModelIssueScanData,
  assertActive: () => void
): Promise<void> => {
  const modelIds = Object.keys(changes).filter((modelId) => {
    if (isValidEntityId(modelId)) return true;
    logger.warn('Invalid model ID in model issue scan job', { modelId, ...scope });
    return false;
  });
  if (modelIds.length === 0) return;

  const models = await injectRepo(AIModelRepoToken).listIssueScanModels(modelIds);
  const modelsById = new Map(models.map((model) => [String(model._id), model]));
  const appTypes = new Map(
    models.map(({ _id, type }) => [String(_id), AppReplaceableModelTypeSchema.parse(type)])
  );
  const teamId = scope.scope === 'team' ? scope.teamId : undefined;
  const teamSystemModelIds = modelIds.filter((id) => changes[id].modelScope === 'system');
  const teamDisabledModelIds =
    teamId && teamSystemModelIds.length
      ? (
          await findTeamDisabledSystemModels({ teamIds: [teamId], modelIds: teamSystemModelIds })
        ).get(teamId)
      : undefined;
  // TODO: 支持团队禁用系统模型后，系统级扫描按资源页批量读取团队禁用状态。
  const getEffectiveStatus = (modelId: string) =>
    resolveEffectiveModelStatus(modelsById.get(modelId), teamDisabledModelIds?.has(modelId));
  const existingIds: string[] = [];
  const referenceScanIds: string[] = [];

  for (const modelId of modelIds) {
    const { initialStatus, modelScope, wasActive } = changes[modelId];
    const model = modelsById.get(modelId);
    if (
      (scope.scope === 'system' && modelScope !== 'system') ||
      (model &&
        (model.scope !== modelScope || (modelScope === 'team' && String(model.teamId) !== teamId)))
    ) {
      logger.warn('Model is outside model issue scan scope', { modelId, ...scope });
      continue;
    }
    const currentStatus = getEffectiveStatus(modelId);
    if (currentStatus !== 'active' && (initialStatus === 'active' || wasActive)) {
      referenceScanIds.push(modelId);
    } else {
      existingIds.push(modelId);
    }
  }

  const appRepo = injectRepo(AppRepoToken);
  const scanApps = async (ids: string[], existingOnly: boolean) => {
    const appIds = ids.filter((modelId) => !appTypes.has(modelId) || appTypes.get(modelId));
    if (appIds.length === 0) return;
    const matchModelIds = new Set(appIds);

    const loadIncrement = (modelIds: readonly string[]) =>
      modelIds.flatMap((modelId): AppModelIssue[] => {
        const status = getEffectiveStatus(modelId);
        if (status === 'active') return [];
        const modelType = appTypes.get(modelId);
        return [{ modelId, status, ...(status === 'invalid' && modelType && { modelType }) }];
      });

    await forEachScanPage(
      (afterAppId) =>
        appRepo.findModelIssueScanPage({
          teamId,
          afterAppId,
          existingModelIds: existingOnly ? appIds : undefined,
          limit: PAGE_SIZE
        }),
      async (rows) => {
        const resourcesById = existingOnly
          ? undefined
          : await findPublishedVersionModelResources({
              versionIds: [
                ...new Set(
                  rows.flatMap(({ publishedVersionId }) =>
                    publishedVersionId ? [publishedVersionId] : []
                  )
                )
              ],
              modelIds: appIds
            });

        await writeScanRows(rows, async (row) => {
          if (existingOnly) {
            const handledModelIds = (row.modelIssues ?? [])
              .map(({ modelId }) => modelId)
              .filter((modelId) => matchModelIds.has(modelId));
            if (handledModelIds.length === 0) return;
            assertActive();
            await appRepo.updateModelIssuesIfCurrent({
              expected: row,
              patch: {
                handledModelIds,
                issues: loadIncrement(handledModelIds),
                existingOnly: true
              }
            });
            return;
          }

          const { publishedVersionId } = row;
          if (!publishedVersionId) return;
          let currentRow = row;
          let resources = resourcesById?.get(publishedVersionId);
          for (let attempt = 1; attempt <= MAX_APP_UPDATE_ATTEMPTS; attempt++) {
            const matchedIds = [...new Set(getAppResourceModelIds(resources))]
              .filter((modelId) => matchModelIds.has(modelId))
              .sort();
            const issues = loadIncrement(matchedIds);
            if (issues.length === 0) return;
            assertActive();
            const written = await appRepo.updateModelIssuesIfCurrent({
              expected: currentRow,
              matchUpdateTime: true,
              patch: { handledModelIds: matchedIds, issues }
            });
            if (written) return;

            // 指针变化由发布事务重算。指针仍相同说明快照可能原地改过，须重新匹配。
            const latest = await appRepo.findModelIssueScanRow(currentRow);
            if (!latest) return;
            if (attempt === MAX_APP_UPDATE_ATTEMPTS) break;
            currentRow = latest;
            resources = (
              await findPublishedVersionModelResources({
                versionIds: [publishedVersionId],
                modelIds: appIds
              })
            ).get(publishedVersionId);
          }
          logger.warn('Published app repeatedly changed during model issue scan', {
            appId: row._id
          });
        });
      },
      assertActive
    );
  };

  const scanDatasets = async (ids: string[], existingOnly: boolean) => {
    if (ids.length === 0) return;
    const matchModelIds = new Set(ids);
    const datasetRepo = injectRepo(DatasetRepoToken);

    await forEachScanPage(
      (afterDatasetId) =>
        datasetRepo.findModelIssueScanPage({
          teamId,
          afterDatasetId,
          modelIds: ids,
          existingOnly,
          limit: PAGE_SIZE
        }),
      async (rows) => {
        await writeScanRows(rows, async (row) => {
          const references = existingOnly
            ? (row.modelIssues ?? [])
            : datasetModelSlotValues.flatMap((slot) => {
                const ref = getStaticModelReference({
                  modelId: row[datasetModelSlots[slot]]
                });
                return ref ? [{ ...ref, slot }] : [];
              });
          const matches = references.filter(
            (ref): ref is { modelId: string; slot: DatasetModelIssue['slot'] } =>
              ref.slot !== UNKNOWN_ENUM_VALUE && matchModelIds.has(ref.modelId)
          );
          if (matches.length === 0) return;
          const issues = matches.flatMap(({ modelId, slot }): DatasetModelIssue[] => {
            const status = getEffectiveStatus(modelId);
            return status === 'active' ? [] : [{ modelId, slot, status }];
          });
          assertActive();
          await datasetRepo.updateModelIssuesIfCurrent({
            expected: row,
            handledModelIds: [...new Set(matches.map(({ modelId }) => modelId))],
            issues,
            existingOnly
          });
        });
      },
      assertActive
    );
  };

  await scanApps(existingIds, true);
  await scanDatasets(existingIds, true);
  await scanApps(referenceScanIds, false);
  await scanDatasets(referenceScanIds, false);
};

const forEachScanPage = async <Row extends { _id: { toString(): string } }>(
  loadPage: (afterId?: string) => Promise<Row[]>,
  onPage: (rows: Row[]) => Promise<void>,
  assertActive: () => void
) => {
  let afterId: string | undefined;
  for (;;) {
    assertActive();
    const rows = await loadPage(afterId);
    if (rows.length === 0) return;
    await onPage(rows);
    if (rows.length < PAGE_SIZE) return;
    afterId = String(rows[rows.length - 1]._id);
  }
};

const writeScanRows = async <Row extends { _id: { toString(): string } }>(
  rows: readonly Row[],
  write: (row: Row) => Promise<void>
) => {
  for (let i = 0; i < rows.length; i += WRITE_CONCURRENCY) {
    // 等本批已发出的操作全部结束后才抛基础设施错误，避免任务释放租约时仍有数据库写入。
    const batch = rows.slice(i, i + WRITE_CONCURRENCY);
    const results = await Promise.allSettled(batch.map(write));
    const infrastructureFailure = results.find((result, index) => {
      if (result.status === 'fulfilled') return false;
      const error: unknown = result.reason;
      // MongoDB 文档校验、文档体积和历史字段类型问题只影响当前资源。
      const badRecord =
        (error instanceof Error &&
          (error.name === 'CastError' || error.name === 'ValidationError')) ||
        (typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error.code === 121 || error.code === 10334 || error.code === 28651));
      if (!badRecord) return true;
      logger.warn('Cannot update model issues for resource', {
        resourceId: String(batch[index]._id),
        error
      });
      return false;
    });
    if (infrastructureFailure?.status === 'rejected') throw infrastructureFailure.reason;
  }
};
