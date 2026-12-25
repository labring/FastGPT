import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { AppTypeEnum, AppTypeList } from '@fastgpt/global/core/app/constants';
import { datasetModelSlots, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  ReplacePersonalModelReferencesBody,
  ReplacePersonalModelReferencesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import {
  ManagePermissionVal,
  OwnerPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { createSystemToolResourceKeyCache } from '@fastgpt/service/core/app/resource/service';
import {
  findDatasetModelReplacementRow,
  getDatasetReferenceId
} from '@fastgpt/service/core/dataset/entity';
import { datasetEmbeddingRebuildInProgress } from '@fastgpt/service/core/dataset/training/orchestration';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { authDatasetByTmbId } from '@fastgpt/service/support/permission/dataset/auth';
import { preparePersonalModelReplacement, type authPersonalModelReferences } from './auth';
import {
  createModelReplacementAudit,
  modelReferenceWriteConcurrency,
  ReferenceConflictError,
  ReplacementConditionsChangedError,
  replaceDatasetIndexModel,
  replaceDatasetLanguageModels,
  replacePublishedApp,
  type ReplacementContext,
  type ResolveDatasetTarget
} from './replace';

type Actor = Awaited<ReturnType<typeof authPersonalModelReferences>>;
type PreparedReplacement = Awaited<ReturnType<typeof preparePersonalModelReplacement>>;
type Member = Awaited<ReturnType<PreparedReplacement['assertCanContinue']>>;

const logger = getLogger(LogCategories.MODULE.AI.CONFIG);
const conditionsChanged = i18nT('config_model:replace_conditions_changed');
const referencesFailed = i18nT('config_model:replace_references_failed');
const outcomeUnconfirmed = i18nT('config_model:replace_outcomes_unconfirmed');

/** 仅替换请求指定的资源，单条失败保留明细，目录或成员权限变化后停止后续批次。 */
export const replacePersonalModelReferences = async (
  actor: Actor,
  body: ReplacePersonalModelReferencesBody
): Promise<ReplacePersonalModelReferencesResponse> => {
  const { teamId, tmbId } = actor;
  const plan = await preparePersonalModelReplacement(actor, body);
  const { recordReplacement, writeAuditLog } = createModelReplacementAudit(actor, ({ modelId }) =>
    modelId ? plan.getSourceName(modelId) : undefined
  );

  let stopped: ReplacementConditionsChangedError | undefined;
  let validation: Promise<Member> | undefined;
  const assertCanContinue = async () => {
    if (stopped) throw stopped;
    // 合并同时到达写入点的复验；完成后清除，后续批次仍读取实时权限与目录。
    validation ??= plan
      .assertCanContinue()
      .catch((cause: unknown) => {
        stopped = new ReplacementConditionsChangedError(conditionsChanged, { cause });
        throw stopped;
      })
      .finally(() => {
        validation = undefined;
      });
    return validation;
  };

  const context = { actor, handle: plan.handle, lookup: plan.lookup, recordReplacement };
  const toolModelKeyCache = createSystemToolResourceKeyCache();
  const actions: { id: string; run: (member: Member) => Promise<void> }[] =
    body.resourceType === 'app'
      ? body.items.map(({ appId, replacements }) => {
          const targets = new Map(replacements.map(({ from, to }) => [from, plan.getTarget(to)]));
          const authorize = async (member: Member) => {
            const { app } = await authAppByTmbId({
              tmbId,
              appId,
              per: WritePermissionVal,
              tmbInfo: member
            });
            if (!AppTypeList.includes(app.type) && app.type !== AppTypeEnum.workflowTool) {
              throw AppErrEnum.invalidAppType;
            }
            if (!app.publishedVersionId) throw AppErrEnum.unExist;
            return String(app.publishedVersionId);
          };

          return {
            id: appId,
            run: async (member) => {
              const publishedVersionId = await authorize(member);
              await replacePublishedApp({
                candidate: { appId, publishedVersionId },
                context: {
                  ...context,
                  assertWritable: async () => {
                    await authorize(await assertCanContinue());
                  }
                },
                plan: {
                  matchesAppModelId: (id) => targets.has(id),
                  resolveTarget: ({ modelId }, type) => {
                    const target = modelId ? targets.get(modelId) : undefined;
                    return target?.type === type ? target : undefined;
                  }
                },
                toolModelKeyCache
              });
            }
          };
        })
      : body.items.map(({ datasetId, replacements }) => {
          const resolveTarget: ResolveDatasetTarget = (row, slot) => {
            const modelId = getDatasetReferenceId(row[datasetModelSlots[slot]]);
            const explicit = replacements.find(
              ({ from, slot: requestedSlot }) => from === modelId && requestedSlot === slot
            );
            const wildcard = replacements.find(
              ({ from, slot }) => from === modelId && slot === undefined
            );
            const pair = explicit ?? wildcard;
            if (!pair) return;
            const target = plan.getTarget(pair.to);
            const type = slot === 'embedding' ? ModelTypeEnum.embedding : ModelTypeEnum.llm;
            if (target.type !== type) {
              // 仅省略槽位时可以忽略类型不相符的引用，显式槽位是写入要求。
              if (explicit) throw new UserConfigError(ModelErrEnum.invalidModelConfig);
              return;
            }
            if (slot === 'vlm' && target.type === ModelTypeEnum.llm && !target.config.vision) {
              throw new UserConfigError(i18nT('config_model:replace_target_requires_vision'));
            }
            if (slot === 'audio' && target.type === ModelTypeEnum.llm && !target.config.audio) {
              throw new UserConfigError(i18nT('config_model:replace_target_requires_audio'));
            }
            if (slot === 'video' && target.type === ModelTypeEnum.llm && !target.config.video) {
              throw new UserConfigError(i18nT('config_model:replace_target_requires_video'));
            }
            return target;
          };
          const authorize = async (member: Member, per: number) => {
            const { dataset } = await authDatasetByTmbId({
              tmbId,
              datasetId,
              per,
              tmbInfo: member
            });
            if (dataset.type === DatasetTypeEnum.folder) throw DatasetErrEnum.unExist;
            return dataset;
          };

          return {
            id: datasetId,
            run: async (member) => {
              const dataset = await authorize(member, ManagePermissionVal);
              const row = await findDatasetModelReplacementRow({ teamId, datasetId });
              if (!row) throw DatasetErrEnum.unExist;
              // 同一条请求同时涉及索引和语言槽位时，先确认索引权限，再提交任何语言修改。
              if (resolveTarget(row, 'embedding') && !dataset.permission.isOwner) {
                throw DatasetErrEnum.unAuthDataset;
              }
              const datasetContext: ReplacementContext = {
                ...context,
                assertWritable: async () => {
                  await authorize(await assertCanContinue(), OwnerPermissionVal);
                }
              };
              await replaceDatasetLanguageModels({
                row,
                context: datasetContext,
                resolveTarget,
                authorizeWrite: async (current) => {
                  const per = resolveTarget(current, 'embedding')
                    ? OwnerPermissionVal
                    : ManagePermissionVal;
                  await authorize(await assertCanContinue(), per);
                }
              });
              await replaceDatasetIndexModel({ row, context: datasetContext, resolveTarget });
            }
          };
        });
  const failedItems: NonNullable<ReplacePersonalModelReferencesResponse['failedItems']> = [];
  let hasUnknownOutcomes = false;
  for (let index = 0; index < actions.length; index += modelReferenceWriteConcurrency) {
    let member: Member;
    try {
      member = await assertCanContinue();
    } catch (error) {
      logger.warn('Personal model replacement interrupted', { teamId, tmbId, error });
      failedItems.push(
        ...actions.slice(index).map(({ id }) => ({ id, reason: conditionsChanged }))
      );
      break;
    }
    const failures = await Promise.all(
      actions.slice(index, index + modelReferenceWriteConcurrency).map(async ({ id, run }) => {
        try {
          if (stopped) throw stopped;
          await run(member);
        } catch (error) {
          if (isDbTransactionOutcomeUnknownError(error)) hasUnknownOutcomes = true;
          logger.warn('Personal model replacement failed for resource', {
            teamId,
            tmbId,
            id,
            error
          });
          return { id, reason: replacementFailureReason(error) };
        }
      })
    );
    failedItems.push(...failures.filter((item) => item !== undefined));
  }

  const completed = failedItems.length === 0;
  await writeAuditLog(completed);
  return completed
    ? { completed }
    : {
        completed,
        error: stopped?.message ?? (hasUnknownOutcomes ? outcomeUnconfirmed : referencesFailed),
        failedItems
      };
};

const replacementFailureReason = (error: unknown) => {
  if (isDbTransactionOutcomeUnknownError(error)) return outcomeUnconfirmed;
  if (
    error instanceof ReferenceConflictError ||
    error instanceof ReplacementConditionsChangedError
  ) {
    return conditionsChanged;
  }
  if (error === datasetEmbeddingRebuildInProgress) {
    return i18nT('dataset:the_knowledge_base_has_indexes_that_are_being_trained_or_being_rebuilt');
  }
  if (error instanceof UserError) return ERROR_RESPONSE[error.message]?.message ?? error.message;
  if (typeof error === 'string' && ERROR_RESPONSE[error]) return ERROR_RESPONSE[error].message;
  return referencesFailed;
};
