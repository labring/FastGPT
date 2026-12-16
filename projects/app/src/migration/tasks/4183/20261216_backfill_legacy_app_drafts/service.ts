import pLimit from 'p-limit';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { filterWorkflowEdgesWithExistingNodes } from '@fastgpt/global/common/workflow/connection';
import { isLegacyV1Workflow } from '@fastgpt/global/common/workflow/migration';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import {
  encodeHttpToolSetNodesForStorage,
  encodeMcpToolSetNodesForStorage
} from '@fastgpt/service/core/app/jsonSchemaStorage';
import { getAppDraftResourceBaseline } from '@fastgpt/service/core/app/resource/service';
import { normalizeAppWorkflow } from '@fastgpt/service/core/app/version/controller';
import { normalizeMigrationFailure } from '@/migration/utils';
import {
  buildRecoveredDraftVersionId,
  commitRecoveredLegacyAppDraft,
  isRecoverableAppType,
  readCandidateAppById,
  readLatestAppVersion,
  toObjectId,
  type RawLatestAppVersionDocument,
  type RawLegacyAppDocument,
  type RecoverableWorkflowAppType
} from './mongo/legacyAppDraft';

const BATCH_CONCURRENCY = 20;
const MAX_STALE_RECOMPUTE_ATTEMPTS = 2;

type NormalizedComparableWorkflow = {
  nodes: ReturnType<typeof normalizeAppWorkflow>['nodes'];
  edges: ReturnType<typeof filterWorkflowEdgesWithExistingNodes>;
  chatConfig: AppChatConfigType;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isObjectIdLike = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  '_bsontype' in value &&
  value._bsontype === 'ObjectId';

/** 忽略对象键顺序与 undefined 字段的规范化深比较，同时正确比较 Date / RegExp / ObjectId / NaN。 */
const isCanonicalEqual = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (typeof left === 'number' && typeof right === 'number') {
    return Number.isNaN(left) && Number.isNaN(right);
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }

  if (left instanceof Date || right instanceof Date) {
    if (!(left instanceof Date) || !(right instanceof Date)) return false;
    const leftTime = left.getTime();
    const rightTime = right.getTime();
    return leftTime === rightTime || (Number.isNaN(leftTime) && Number.isNaN(rightTime));
  }

  if (left instanceof RegExp || right instanceof RegExp) {
    return (
      left instanceof RegExp &&
      right instanceof RegExp &&
      left.source === right.source &&
      left.flags === right.flags
    );
  }

  if (isObjectIdLike(left) || isObjectIdLike(right)) {
    return isObjectIdLike(left) && isObjectIdLike(right) && String(left) === String(right);
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => isCanonicalEqual(item, right[index]));
  }

  if (!isPlainObject(left) || !isPlainObject(right)) {
    return false;
  }

  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;

  return leftKeys.every(
    (key) =>
      Object.hasOwn(right, key) &&
      right[key] !== undefined &&
      isCanonicalEqual(left[key], right[key])
  );
};

const normalizeStoredWorkflow = (
  workflow: { nodes: unknown[]; edges: unknown[]; chatConfig?: unknown },
  appType: RecoverableWorkflowAppType
): NormalizedComparableWorkflow => {
  const normalized = normalizeAppWorkflow(workflow, appType);
  return {
    nodes: normalized.nodes,
    edges: filterWorkflowEdgesWithExistingNodes(normalized),
    chatConfig: normalized.chatConfig
  };
};

/**
 * 消除 Mongoose chatConfig 子文档默认空数组（variables / entryPoints）造成的对比噪声，
 * 既避免已同步应用误判，也保证重复执行幂等。
 */
const toComparableWorkflow = (workflow: NormalizedComparableWorkflow) => ({
  nodes: workflow.nodes,
  edges: workflow.edges,
  chatConfig: {
    ...workflow.chatConfig,
    variables: workflow.chatConfig.variables?.length ? workflow.chatConfig.variables : undefined,
    entryPoints: workflow.chatConfig.entryPoints?.length
      ? workflow.chatConfig.entryPoints
      : undefined
  }
});

const isAppSnapshotUnchanged = (
  expected: RawLegacyAppDocument,
  current: RawLegacyAppDocument
): boolean =>
  expected.type === current.type &&
  isCanonicalEqual(expected.modules, current.modules) &&
  isCanonicalEqual(expected.edges, current.edges) &&
  isCanonicalEqual(expected.chatConfig, current.chatConfig) &&
  isCanonicalEqual(expected.resourceRefs, current.resourceRefs) &&
  String(expected.tmbId ?? '') === String(current.tmbId ?? '') &&
  String(expected.teamId ?? '') === String(current.teamId ?? '');

const isVersionSnapshotUnchanged = (
  expected: RawLatestAppVersionDocument,
  current: RawLatestAppVersionDocument
): boolean =>
  String(expected._id ?? '') === String(current._id ?? '') &&
  expected.time instanceof Date &&
  current.time instanceof Date &&
  expected.time.getTime() === current.time.getTime() &&
  isCanonicalEqual(expected.nodes, current.nodes) &&
  isCanonicalEqual(expected.edges, current.edges) &&
  isCanonicalEqual(expected.chatConfig, current.chatConfig);

/**
 * 对单个应用判定并恢复升级前未同步到 app_versions 的旧草稿：
 * 1. 仅处理未软删、白名单类型、非空非 V1 工作流应用；
 * 2. 无历史版本或最新版本时间 >= T_upgrade 一律跳过，绝不覆盖升级后编辑；
 * 3. 归一化比对一致即跳过；不一致时复用 getAppDraftResourceBaseline 计算授权资源快照；
 * 4. 提交阶段持双文档写锁核对完整快照，若期间发生原地更新（如模型替换）则最多重读重算一次。
 */
const recoverLegacyAppDraft = async ({
  app,
  upgradeCutoffAt,
  signal
}: {
  app: RawLegacyAppDocument;
  upgradeCutoffAt: Date;
  signal?: AbortSignal;
}): Promise<void> => {
  let currentApp: RawLegacyAppDocument | null = app;

  for (let attempt = 0; attempt < MAX_STALE_RECOMPUTE_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    if (!currentApp) return;
    if (currentApp.deleteTime !== null && currentApp.deleteTime !== undefined) return;
    if (!isRecoverableAppType(currentApp.type)) return;
    if (
      !Array.isArray(currentApp.modules) ||
      currentApp.modules.length === 0 ||
      isLegacyV1Workflow(currentApp.modules)
    ) {
      return;
    }

    const appId = toObjectId(currentApp._id);
    if (!appId) {
      throw new Error('App has missing or invalid _id');
    }
    const recoveredVersionId = buildRecoveredDraftVersionId(appId);

    // 1. 读取该应用当前最新 version；无 version 时运行时已自动回退 apps.modules，无需补建。
    const latestVersion = await readLatestAppVersion(appId);
    if (!latestVersion) return;
    if (String(latestVersion._id) === String(recoveredVersionId)) {
      return;
    }
    if (!(latestVersion.time instanceof Date) || Number.isNaN(latestVersion.time.getTime())) {
      throw new Error('Latest app version is missing a valid timestamp');
    }

    // 2. 升级后产生过任意版本写入（手动保存、发布或自动保存），说明用户已在现行链路编辑，跳过以免覆盖。
    if (latestVersion.time.getTime() >= upgradeCutoffAt.getTime()) {
      return;
    }

    // 3. 经同一工作流归一化器处理后再做规范化深比对，过滤改名/格式差异并保证重试幂等。
    const normalizedLegacy = normalizeStoredWorkflow(
      {
        nodes: currentApp.modules,
        edges: Array.isArray(currentApp.edges) ? currentApp.edges : [],
        chatConfig: currentApp.chatConfig
      },
      currentApp.type
    );
    const normalizedLatest = normalizeStoredWorkflow(
      {
        nodes: Array.isArray(latestVersion.nodes) ? latestVersion.nodes : [],
        edges: Array.isArray(latestVersion.edges) ? latestVersion.edges : [],
        chatConfig: latestVersion.chatConfig
      },
      currentApp.type
    );

    if (
      isCanonicalEqual(
        toComparableWorkflow(normalizedLegacy),
        toComparableWorkflow(normalizedLatest)
      )
    ) {
      return;
    }

    // 4. 在事务外严格校验所有者与团队 24 位 ObjectId，并复用业务域 getAppDraftResourceBaseline 计算授权快照。
    const tmbObjectId = toObjectId(currentApp.tmbId);
    if (!tmbObjectId) {
      throw new Error('App has missing or invalid tmbId');
    }
    const teamObjectId = toObjectId(currentApp.teamId);
    if (!teamObjectId) {
      throw new Error('App has missing or invalid teamId');
    }
    const tmbId = String(tmbObjectId);
    const teamId = String(teamObjectId);
    const resources = await getAppDraftResourceBaseline({
      appId: String(appId),
      teamId,
      draftVersion: {
        appId: String(appId),
        nodes: normalizedLegacy.nodes,
        chatConfig: normalizedLegacy.chatConfig,
        resourceRefs: currentApp.resourceRefs
      }
    });

    // 内联工具集节点的 JSON Schema 可能包含 $schema / 点号键，落库前按既有存储编解码规范编码，避免 Mongo 4.4 BSON 校验失败。
    const storageNodes = encodeHttpToolSetNodesForStorage(
      encodeMcpToolSetNodesForStorage(normalizedLegacy.nodes)
    );

    // 5. 事务内持双文档写锁复核完整源快照与最新版本快照，避免并发替换模型或编辑后写入陈旧草稿。
    signal?.throwIfAborted();
    const expectedApp = currentApp;
    const outcome = await commitRecoveredLegacyAppDraft({
      appId,
      recoveredVersionId,
      upgradeCutoffAt,
      draftPayload: {
        tmbId,
        nodes: storageNodes,
        edges: normalizedLegacy.edges,
        chatConfig: normalizedLegacy.chatConfig,
        resources
      },
      isSnapshotUnchanged: (lockedApp, lockedLatestVersion) =>
        isAppSnapshotUnchanged(expectedApp, lockedApp) &&
        isVersionSnapshotUnchanged(latestVersion, lockedLatestVersion),
      signal
    });

    if (outcome !== 'stale') {
      return;
    }

    if (attempt + 1 < MAX_STALE_RECOMPUTE_ATTEMPTS) {
      signal?.throwIfAborted();
      currentApp = await readCandidateAppById(appId);
    }
  }

  throw new Error('App or latest version changed repeatedly while recovering legacy draft');
};

/**
 * 以有界并发逐条隔离处理一批历史草稿恢复。
 * 任一项命中中止或事务终态未知异常（`DbTransactionOutcomeUnknownError`）时立即通过批次级 AbortController
 * 停止派发后续排队项，并等待全部在途事务排空后再抛出首个致命异常，避免后台孤儿写残留。
 */
export const backfillLegacyAppDraftBatch = async ({
  apps,
  upgradeCutoffAt,
  signal
}: {
  apps: RawLegacyAppDocument[];
  upgradeCutoffAt: Date;
  signal?: AbortSignal;
}): Promise<{ failures: Map<string, string> }> => {
  const failures = new Map<string, string>();
  if (apps.length === 0) return { failures };

  signal?.throwIfAborted();

  const batchController = new AbortController();
  const onExternalAbort = () => {
    batchController.abort(signal?.reason);
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  let firstFatalError: unknown;
  const hasFatalError = () => firstFatalError !== undefined;
  const recordFatalError = (error: unknown) => {
    if (!hasFatalError()) {
      firstFatalError = error;
    }
    if (!batchController.signal.aborted) {
      batchController.abort(error);
    }
  };

  const limit = pLimit(BATCH_CONCURRENCY);
  try {
    await Promise.allSettled(
      apps.map((app) =>
        limit(async () => {
          if (batchController.signal.aborted || hasFatalError()) return;
          const appId = String(app._id);
          try {
            await recoverLegacyAppDraft({
              app,
              upgradeCutoffAt,
              signal: batchController.signal
            });
          } catch (error) {
            if (batchController.signal.aborted || isDbTransactionOutcomeUnknownError(error)) {
              recordFatalError(error);
              return;
            }
            failures.set(appId, normalizeMigrationFailure(error).message);
          }
        })
      )
    );
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
  }

  if (hasFatalError()) {
    throw firstFatalError;
  }
  signal?.throwIfAborted();

  return { failures };
};
