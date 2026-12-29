/**
 * 沙盒业务层：编排 Skill Edit runtime 的上下文解析、初始化、就绪保证与工作区打包。
 *
 * 统一依赖 OpenSandbox + 持久化 PVC 与单行迁移门禁：运行中或已停止实例升级镜像时，
 * 直接在 `getSandboxClient` 内完成同 PVC 静默重建，不再需要独立升级状态/弹窗流程。
 */
import { once } from 'node:events';
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import type { AgentSkillsVersionDTO } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo.type';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type { SandboxInstanceDTO } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import type { OpenSandboxClient } from '../../infrastructure/opensandbox/opensandbox';
import type { SandboxCreateSpec } from '../../infrastructure/opensandbox/type';
import { joinSandboxPath } from '../../utils';
import { DEFAULT_GITIGNORE_CONTENT } from '../../../skill/package/constants';
import {
  extractRuntimeSkillsFromSkillMdFiles,
  MAX_SKILL_MD_ENTRY_BYTES,
  type SkillMdFileInput
} from '../../../skill/package/runtimeMetadata';
import { type SkillStorageInfo, uploadSkillPackageStream } from '../../../skill/package/storage';
import { findSkillMdEntries } from '../../../skill/utils';
import type { RuntimeSkillMetadataType } from '@fastgpt/global/core/ai/skill/type';
import {
  ArchiveTooLargeError,
  InvalidArchiveEntryPathError,
  parseTarZstStream
} from '../../../../../common/file/tarZst';
import { packSandboxDirectory } from '../ideAgent';
import { EDIT_DEBUG_SANDBOX_CHAT_ID, getEditDebugSandboxId } from '../../../skill/edit/config';
import { getOpenSandboxRuntimeConfig } from '../../infrastructure/opensandbox/config';
import { getSandboxStaticRuntimePaths } from '../../infrastructure/opensandbox/runtimeProfile';
import { SandboxStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { isKnownAgentSkillSource } from '@fastgpt/global/core/ai/skill/utils';
import {
  connectToOpenSandbox,
  disconnectSandbox
} from '../../infrastructure/opensandbox/opensandbox';
import type { SandboxClient } from '../runtime/client';
import { getSandboxClient } from '../runtime/client';
import { getLogger, LogCategories } from '../../../../../common/logger';
import { getSkillPackageMaxBytes } from '../../config';
import type { SandboxStatusItemType } from '@fastgpt/global/core/chat/type';
import { assertSandboxAvailable } from '../availability';
import {
  emptyWorkDirectory,
  preparePackageMirrors,
  prepareWorkDirectory,
  prepareSandbox,
  type SandboxPrepareContext,
  type SandboxPrepareStep
} from '../runtime/prepare';
import { deploySkillPackage } from '../runtime/skill/prepare';
import { withAgentSandboxLease } from '../runtime/entrypoint';
import { isRedisLeaseError, type RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import { UserError } from '@fastgpt/global/common/error/utils';
import { extractSandboxErrorDiagnostic } from '../../observability/diagnostic';
import { isSandboxErrorRecorded, recordSandboxRuntimeFailed } from '../../observability/events';

const addLog = getLogger(LogCategories.MODULE.AI.SANDBOX);
const EDIT_DEBUG_SANDBOX_SCENARIO = 'edit-debug';

export type SkillEditRuntimeContext = {
  skillId: string;
  teamId: string;
  createConfig: SandboxCreateSpec;
  runtimeImage?: string;
  currentVersion: AgentSkillsVersionDTO;
  sessionId: string;
  targetVersionId: string;
  existingInstance: SandboxInstanceDTO | null;
};

export type InitSkillEditRuntimeSandboxParams = {
  context: SkillEditRuntimeContext;
  onProgress?: (status: SandboxStatusItemType) => void;
};

/**
 * 构建 Skill Edit runtime 的后端上下文。
 *
 * 目标镜像只从后端 runtime profile / createConfig 派生，不从客户端入参透传。
 */
export async function getSkillEditRuntimeContext(params: {
  skillId: string;
  teamId: string;
}): Promise<SkillEditRuntimeContext> {
  const { skillId, teamId } = params;

  await assertSandboxAvailable(teamId);

  const skill = await injectRepo(AgentSkillRepoToken).findActiveById({
    id: skillId,
    teamId
  });

  if (!skill) {
    throw new Error('Skill not found or access denied');
  }

  if (!isKnownAgentSkillSource(skill.source) || skill.type !== AgentSkillTypeEnum.skill) {
    throw new UserError(SkillErrEnum.unAuthSkill);
  }

  if (skill.creationStatus !== AgentSkillCreationStatusEnum.ready) {
    throw new UserError(skill.creationError || SkillErrEnum.noStorage);
  }

  if (!skill.currentVersionId) {
    throw new Error('Skill package not found - no current version available');
  }

  const currentVersion = await injectRepo(AgentSkillsVersionRepoToken).findByIdAndSkillId({
    id: String(skill.currentVersionId),
    skillId
  });

  if (!currentVersion) {
    throw new Error('No current version found for skill');
  }

  const sessionId = getEditDebugSandboxId(skillId);
  const runtimeMetadata = {
    skillId,
    teamId,
    sessionId,
    scenario: EDIT_DEBUG_SANDBOX_SCENARIO
  };

  const { image: runtimeImage, createConfig } = getOpenSandboxRuntimeConfig({
    sourceType: ChatSourceTypeEnum.skillEdit,
    createConfig: {
      metadata: runtimeMetadata
    }
  });

  const existingInstance = await injectRepo(SandboxInstanceRepoToken).findBySource({
    sourceType: ChatSourceTypeEnum.skillEdit,
    sourceId: skillId,
    userId: ChatSourceTypeEnum.skillEdit
  });

  return {
    skillId,
    teamId,
    createConfig,
    runtimeImage,
    currentVersion,
    sessionId,
    targetVersionId: currentVersion._id,
    existingInstance
  };
}

/**
 * 初始化 Skill Edit runtime sandbox。
 *
 * 通过 `getSandboxClient` 自动完成冷恢复、同 PVC 静默换镜像与运行激活；
 * 仅在首次创建或已部署 `versionId` 变更时清理非系统工作区内容并从 S3 解压写入目标版本包。
 */
export async function initSkillEditRuntimeSandbox({
  context,
  onProgress
}: InitSkillEditRuntimeSandboxParams): Promise<void> {
  const {
    skillId,
    teamId,
    createConfig,
    runtimeImage,
    currentVersion,
    sessionId,
    targetVersionId,
    existingInstance
  } = context;
  const { workDirectory, skillsRootPath } = getSandboxStaticRuntimePaths();

  addLog.info('[Sandbox] Initializing skill edit runtime sandbox', {
    skillId,
    teamId
  });

  const prepareContext = (
    activeClient: SandboxClient,
    lease?: RedisLeaseContext
  ): SandboxPrepareContext => ({
    sandbox: activeClient.opensandbox,
    sandboxClient: activeClient,
    lease,
    workDirectory
  });

  const reportProgress = (sandboxId: string) => (phase: SandboxStatusItemType['phase']) =>
    onProgress?.({ sandboxId, phase });

  if (existingInstance) {
    addLog.info('[Sandbox] Existing edit-debug sandbox will be activated by runtime client', {
      sandboxId: existingInstance.sandboxId,
      lifecycleStatus: existingInstance.status
    });
  }

  const runtimeState: {
    client: SandboxClient | null;
    shouldCleanupOnFailure: boolean;
  } = {
    client: null,
    shouldCleanupOnFailure: !existingInstance
  };

  let reportedCreating = false;
  const reportCreating = () => {
    if (reportedCreating) return;
    reportedCreating = true;
    onProgress?.({ sandboxId: sessionId, phase: 'creatingContainer' });
  };

  try {
    reportCreating();
    await withAgentSandboxLease({
      sandboxId: sessionId,
      label: `skill-edit:init:${sessionId}`,
      fn: async (lease) => {
        try {
          const client = await getSandboxClient(
            {
              sandboxId: sessionId,
              sourceType: ChatSourceTypeEnum.skillEdit,
              sourceId: skillId,
              userId: ChatSourceTypeEnum.skillEdit,
              chatId: EDIT_DEBUG_SANDBOX_CHAT_ID
            },
            {
              createConfig,
              onUpgrade: reportCreating,
              allowUnsyncedSkillEdit: true
            }
          );
          runtimeState.client = client;
          lease.assertValid();

          const sandboxRepo = injectRepo(SandboxInstanceRepoToken);
          const readLatestInstance = () =>
            sandboxRepo.findBySandboxIdAndSource({
              sandboxId: sessionId,
              sourceType: ChatSourceTypeEnum.skillEdit,
              sourceId: skillId
            });
          const initialSandbox = client.opensandbox;
          const initialSandboxId = initialSandbox.id;
          const initialInstance = await readLatestInstance();
          if (initialInstance?.versionId || initialInstance?.storage?.archive) {
            runtimeState.shouldCleanupOnFailure = false;
          }

          // 将是否需要从 S3 部署目标版本的判定放入 prepareSandbox 重放步骤内：
          // 若准备目录阶段发生容器失效并伴随丢卷自愈（已清空 versionId），新容器重放时实时重查并强制部署目标版本。
          let usedInitialSnapshot = false;
          const syncSkillPackageStep: SandboxPrepareStep<SandboxPrepareContext> = async (
            stepContext
          ) => {
            const sameInitialContainer = initialSandboxId
              ? stepContext.sandbox.id === initialSandboxId
              : stepContext.sandbox === initialSandbox;
            const latestInstance =
              sameInitialContainer && !usedInitialSnapshot
                ? initialInstance
                : await readLatestInstance();
            usedInitialSnapshot = true;
            if (latestInstance?.versionId || latestInstance?.storage?.archive) {
              runtimeState.shouldCleanupOnFailure = false;
            }
            const effectiveInstance = latestInstance ?? existingInstance;
            if (effectiveInstance && effectiveInstance.versionId === targetVersionId) {
              addLog.info(
                '[Sandbox] Skill sandbox resumed with existing volume, skip initial S3 download/unzip',
                { sandboxId: sessionId }
              );
              return stepContext;
            }

            const shouldCleanWorkspaceBeforeDeploy = Boolean(
              existingInstance || latestInstance?.versionId || latestInstance?.storage?.archive
            );
            if (shouldCleanWorkspaceBeforeDeploy && effectiveInstance?.versionId) {
              // 清空工作区前先置空已部署版本标记，防止清空后解压失败导致回切旧版本跳过重解压。
              await sandboxRepo.updateRunningBySandboxId({
                sandboxId: sessionId,
                sourceType: ChatSourceTypeEnum.skillEdit,
                sourceId: skillId,
                userId: ChatSourceTypeEnum.skillEdit,
                teamId,
                versionId: ''
              });
            }

            const cleanedContext = shouldCleanWorkspaceBeforeDeploy
              ? await emptyWorkDirectory()(stepContext)
              : stepContext;
            return deploySkillPackage({
              storageKey: currentVersion.storageKey,
              skillsRootPath,
              onProgress: reportProgress(sessionId)
            })(cleanedContext);
          };

          await prepareSandbox(
            prepareContext(client, lease),
            preparePackageMirrors(),
            prepareWorkDirectory(),
            syncSkillPackageStep
          );

          lease.assertValid();
          const newSandboxDoc = await sandboxRepo.updateRunningBySandboxId({
            sandboxId: sessionId,
            sourceType: ChatSourceTypeEnum.skillEdit,
            sourceId: skillId,
            userId: ChatSourceTypeEnum.skillEdit,
            touchActive: true,
            teamId,
            ...(runtimeImage ? { image: runtimeImage } : {}),
            versionId: targetVersionId
          });

          if (!newSandboxDoc) throw new Error('Failed to find sandbox document after creation');
        } catch (innerError) {
          // 首次创建失败清理必须在仍持有有效租约的临界区内完成，避免锁释放后与并发请求竞争或租约丢失后越权删除。
          if (
            runtimeState.client !== null &&
            runtimeState.shouldCleanupOnFailure &&
            !lease.signal.aborted &&
            !isRedisLeaseError(innerError)
          ) {
            await runtimeState.client.delete().catch((cleanupError) => {
              addLog.warn('[Sandbox] Failed to cleanup sandbox after error', {
                sandboxId: sessionId,
                error: extractSandboxErrorDiagnostic(cleanupError).message
              });
            });
            runtimeState.client = null;
          }
          throw innerError;
        }
      }
    });

    onProgress?.({
      sandboxId: sessionId,
      phase: 'ready'
    });
  } catch (error) {
    if (!(error instanceof UserError) && !isSandboxErrorRecorded(error)) {
      recordSandboxRuntimeFailed({
        error,
        context: {
          sandboxId: sessionId,
          teamId,
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: skillId,
          userId: ChatSourceTypeEnum.skillEdit
        }
      });
    }

    throw error;
  } finally {
    if (runtimeState.client !== null) {
      await disconnectSandbox(runtimeState.client.opensandbox);
    }
  }
}

/** 发布默认应用系统+工作区 `.gitignore` 规则，导出完整工作区时不应用，但均跳过 `package.zip` 与 `.fastgpt/`。 */
const buildSkillExcludePatterns = (applyIgnoreRules: boolean, rootGitignore?: string): string[] => [
  'package.zip',
  '.fastgpt/',
  ...(applyIgnoreRules
    ? [DEFAULT_GITIGNORE_CONTENT, rootGitignore ?? ''].flatMap((content) => content.split(/\r?\n/))
    : [])
];

export type SkillExportZipArchive = NodeJS.ReadableStream & {
  on(event: 'error', listener: (error: Error) => void): unknown;
  append(source: Buffer | Readable, data: { name: string; mode?: number; date?: Date }): unknown;
  finalize(): Promise<void> | void;
  destroy(error?: Error): unknown;
};

const mapSkillArchiveError = (error: unknown): unknown => {
  if (error instanceof ArchiveTooLargeError) {
    return new UserError(SkillErrEnum.archiveTooLarge, undefined, { cause: error });
  }
  if (error instanceof InvalidArchiveEntryPathError) {
    return new UserError(SkillErrEnum.invalidSkillPackage, undefined, { cause: error });
  }
  return error;
};

/** 从运行中容器通过 `POST /archive/pack` 打开工作区 `.tar.zst` 流（发布与导出均跳过符号链接）。 */
async function openSkillEditPackStream(params: {
  sandbox: OpenSandboxClient;
  signal?: AbortSignal;
  applyIgnoreRules?: boolean;
}): Promise<Readable> {
  const { sandbox, signal, applyIgnoreRules = true } = params;
  const { workDirectory } = getSandboxStaticRuntimePaths();
  let rootGitignoreText: string | undefined;
  if (applyIgnoreRules) {
    const [rootGitignore] = await sandbox
      .readFiles([joinSandboxPath(workDirectory, '.gitignore')])
      .catch(() => []);
    if (rootGitignore && !rootGitignore.error) {
      rootGitignoreText = Buffer.from(rootGitignore.content).toString('utf8');
    }
  }
  const tarZstStream = await packSandboxDirectory({
    sandbox,
    targetDirectory: workDirectory,
    excludePatterns: buildSkillExcludePatterns(applyIgnoreRules, rootGitignoreText),
    skipSymlinks: true,
    signal
  });
  if (!tarZstStream) {
    throw new UserError(SkillErrEnum.archiveEmpty);
  }
  return tarZstStream;
}

/**
 * 将编辑态 sandbox 工作区流式打包为 `.tar.zst` 并上传 S3，同时单遍提取可部署结构校验与 `SKILL.md` 元数据。
 *
 * 同一份字节流同时写给 S3 上传与主站解析（`pipe` 自动按较慢一侧背压）；任一侧失败立即中止另一侧，
 * 未绑定版本的临时 S3 对象由上传前登记的临时 TTL 自动回收。
 */
export async function packageAndUploadSkillTarZstInSandbox(params: {
  teamId: string;
  skillId: string;
  packageObjectId: string;
  sandboxId: string;
  instanceId?: string;
  signal?: AbortSignal;
}): Promise<{ storageInfo: SkillStorageInfo; runtimeSkills: RuntimeSkillMetadataType[] }> {
  const maxBytes = getSkillPackageMaxBytes();
  let sandbox: OpenSandboxClient | null = null;
  let stream: Readable | null = null;

  try {
    sandbox = await connectToOpenSandbox({
      sandboxId: params.sandboxId,
      remoteSandboxId: params.instanceId || undefined
    });
    stream = await openSkillEditPackStream({
      sandbox,
      signal: params.signal,
      applyIgnoreRules: true
    });

    const controller = new AbortController();
    const signal = params.signal
      ? AbortSignal.any([params.signal, controller.signal])
      : controller.signal;
    const uploadStream = new PassThrough();
    const inspectStream = new PassThrough();
    let primaryError: unknown;

    const fail = (error: unknown) => {
      primaryError ??= error;
      const normalized = error instanceof Error ? error : new Error(String(error));
      controller.abort(normalized);
      for (const target of [stream, uploadStream, inspectStream]) {
        if (target && !target.destroyed) target.destroy(normalized);
      }
    };
    const failFast = <T>(task: Promise<T>) =>
      task.catch((error) => {
        fail(error);
        throw error;
      });

    stream.on('error', fail);
    stream.pipe(uploadStream);
    stream.pipe(inspectStream);

    const inspect = async (): Promise<RuntimeSkillMetadataType[]> => {
      let entryCount = 0;
      const skillMdFiles: SkillMdFileInput[] = [];

      await parseTarZstStream({
        stream: inspectStream,
        signal,
        maxTotalBytes: maxBytes,
        onEntry: async (entry) => {
          if (entry.type === 'symlink') {
            throw new UserError(SkillErrEnum.archiveSymlinkNotAllowed, undefined, {
              cause: new Error(`Symlink entries are not allowed in skill packages: ${entry.path}`)
            });
          }
          entryCount += 1;
          if (
            entry.type !== 'file' ||
            findSkillMdEntries([{ path: entry.path, isDir: false }]).length === 0
          ) {
            return;
          }
          if (entry.size > MAX_SKILL_MD_ENTRY_BYTES) {
            skillMdFiles.push({
              path: entry.path,
              content: '',
              error: `SKILL.md exceeds maximum metadata size: ${entry.path}`
            });
            return;
          }
          const chunks: Buffer[] = [];
          for await (const chunk of entry.stream) chunks.push(chunk);
          skillMdFiles.push({
            path: entry.path,
            content: Buffer.concat(chunks).toString('utf8')
          });
        }
      });

      if (entryCount === 0) {
        throw new UserError(SkillErrEnum.archiveEmpty);
      }
      return extractRuntimeSkillsFromSkillMdFiles(skillMdFiles);
    };

    const [uploadResult, inspectResult] = await Promise.allSettled([
      failFast(
        uploadSkillPackageStream({
          teamId: params.teamId,
          skillId: params.skillId,
          packageObjectId: params.packageObjectId,
          packageStream: uploadStream,
          signal
        })
      ),
      failFast(inspect())
    ]);

    if (uploadResult.status === 'fulfilled' && inspectResult.status === 'fulfilled') {
      return { storageInfo: uploadResult.value, runtimeSkills: inspectResult.value };
    }
    // uploadSkillPackageStream 上传前已写入 1h 兜底 TTL，校验失败时不物理删 S3，由 TTL 自动回收。
    throw primaryError;
  } catch (error) {
    const mapped = mapSkillArchiveError(error);
    if (!(mapped instanceof UserError) && !isSandboxErrorRecorded(mapped)) {
      recordSandboxRuntimeFailed({
        error: mapped,
        context: {
          sandboxId: params.sandboxId,
          instanceId: params.instanceId,
          teamId: params.teamId,
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: params.skillId,
          userId: ChatSourceTypeEnum.skillEdit
        }
      });
    }
    throw mapped;
  } finally {
    if (stream && !stream.destroyed) {
      stream.destroy();
    }
    if (sandbox) {
      await disconnectSandbox(sandbox);
    }
  }
}

/**
 * 查询当前正在运行的 OpenSandbox Skill Edit sandbox。
 */
export async function getRunningSkillEditSandbox(params: { skillId: string; teamId: string }) {
  const sandboxInfo = await injectRepo(SandboxInstanceRepoToken).findBySandboxIdAndSource({
    sandboxId: getEditDebugSandboxId(params.skillId),
    sourceType: ChatSourceTypeEnum.skillEdit,
    sourceId: params.skillId,
    status: SandboxStatusEnum.running
  });

  if (!sandboxInfo || sandboxInfo.teamId !== params.teamId || !sandboxInfo.versionId) {
    return;
  }

  return sandboxInfo;
}

/**
 * 实时完整导出 Skill Edit 工作区为 `.zip` 流：
 * 1. 不应用 `.gitignore` 规则，不校验 `SKILL.md`；容器与解析侧均跳过符号链接，空工作区（含仅剩软链）返回 `archiveEmpty`；
 * 2. 以 `getSandboxClient.runWithRecovery` 打开 `.tar.zst` 流并严格强制 `maxTotalBytes` 与路径安全校验后边解边压输出到目标流。
 */
export async function streamSkillEditWorkspaceZip(params: {
  skillId: string;
  teamId: string;
  signal?: AbortSignal;
  outputStream: NodeJS.WritableStream;
  createArchive: () => SkillExportZipArchive;
  onHeadersReady: () => void;
  onLeaseAcquired?: () => Promise<void>;
}): Promise<void> {
  const maxTotalBytes = getSkillPackageMaxBytes();
  const sessionId = getEditDebugSandboxId(params.skillId);

  await withAgentSandboxLease({
    sandboxId: sessionId,
    label: `skill-edit:export:${sessionId}`,
    signal: params.signal,
    fn: async (lease) => {
      await params.onLeaseAcquired?.();
      const isEditSandboxNotRunningError = (error: unknown) =>
        error instanceof UserError && error.message === SkillErrEnum.editSandboxNotRunning;

      const initAndLoadSandbox = async () => {
        const context = await getSkillEditRuntimeContext(params);
        await initSkillEditRuntimeSandbox({ context });
        const synced = await getRunningSkillEditSandbox(params);
        if (!synced) {
          throw new UserError(SkillErrEnum.editSandboxNotRunning);
        }
        return synced;
      };

      let sandboxInfo = (await getRunningSkillEditSandbox(params)) ?? (await initAndLoadSandbox());
      params.signal?.throwIfAborted();
      const packSignal = params.signal
        ? AbortSignal.any([lease.signal, params.signal])
        : lease.signal;

      const openClientAndPackStream = async () => {
        const activeClient = await getSandboxClient({
          sandboxId: sandboxInfo.sandboxId,
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: params.skillId,
          userId: ChatSourceTypeEnum.skillEdit,
          chatId: EDIT_DEBUG_SANDBOX_CHAT_ID
        });
        try {
          const stream = await activeClient.runWithRecovery(() =>
            openSkillEditPackStream({
              sandbox: activeClient.opensandbox,
              signal: packSignal,
              applyIgnoreRules: false
            })
          );
          return { activeClient, stream };
        } catch (error) {
          await disconnectSandbox(activeClient.opensandbox);
          throw error;
        }
      };

      let client: SandboxClient | null = null;
      let tarZstStream: Readable | null = null;
      try {
        try {
          ({ activeClient: client, stream: tarZstStream } = await openClientAndPackStream());
        } catch (error) {
          // 激活或断连自愈阶段若因丢卷清空 versionId 被 runtime 统一拦截，在当前可重入租约内重新初始化同步权威版本后再导出。
          if (!isEditSandboxNotRunningError(error)) {
            throw error;
          }
          params.signal?.throwIfAborted();
          sandboxInfo = await initAndLoadSandbox();
          ({ activeClient: client, stream: tarZstStream } = await openClientAndPackStream());
        }

        const streamController = new AbortController();
        const effectiveSignal = AbortSignal.any([packSignal, streamController.signal]);
        const archive = params.createArchive();
        archive.on('error', (error) => streamController.abort(error));
        let zipTask: Promise<void> | undefined;

        try {
          await parseTarZstStream({
            stream: tarZstStream,
            signal: effectiveSignal,
            maxTotalBytes,
            onEntry: async (entry) => {
              // 容器打包已设 skipSymlinks，此处保留跳过逻辑以兼容未同步升级的旧版镜像。
              if (entry.type === 'symlink') {
                return;
              }
              // 空包或首条目校验失败时保留 HTTP 响应，让调用方返回业务错误。
              if (!zipTask) {
                effectiveSignal.throwIfAborted();
                params.onHeadersReady();
                zipTask = pipeline(archive, params.outputStream, { signal: effectiveSignal });
                void zipTask.catch((error) => streamController.abort(error));
              }
              const data = { name: entry.path, mode: entry.mode, date: entry.mtime };
              if (entry.type === 'directory') {
                archive.append(Buffer.alloc(0), data);
                await once(archive, 'entry', { signal: effectiveSignal });
              } else {
                const body = new PassThrough();
                archive.append(body, data);
                // 等归档器消费当前条目，避免小文件被提前缓存在内部队列。
                await Promise.all([
                  pipeline(entry.stream, body, { signal: effectiveSignal }),
                  once(archive, 'entry', { signal: effectiveSignal })
                ]);
              }
            }
          });
          if (!zipTask) throw new UserError(SkillErrEnum.archiveEmpty);
          await Promise.all([archive.finalize(), zipTask]);
        } catch (error) {
          const normalized = error instanceof Error ? error : new Error(String(error));
          streamController.abort(normalized);
          archive.destroy(normalized);
          await zipTask?.catch(() => undefined);
          throw error;
        }
      } catch (error) {
        const mapped = mapSkillArchiveError(error);
        if (!(mapped instanceof UserError) && !isSandboxErrorRecorded(mapped)) {
          recordSandboxRuntimeFailed({
            error: mapped,
            context: {
              sandboxId: sandboxInfo.sandboxId,
              instanceId: sandboxInfo.instanceId,
              teamId: params.teamId,
              sourceType: ChatSourceTypeEnum.skillEdit,
              sourceId: params.skillId,
              userId: ChatSourceTypeEnum.skillEdit
            }
          });
        }
        throw mapped;
      } finally {
        tarZstStream?.destroy();
        if (client) {
          await disconnectSandbox(client.opensandbox);
        }
      }
    }
  });
}
