import type { AuthorizedFileManifestItem } from '@fastgpt/dal/redis/workflow/runPayload';
import { UserError } from '@fastgpt/global/common/error/utils';
import { isChatFileExpiredError } from '@fastgpt/global/core/chat/error';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  type ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { isChatFileResolvedType } from '@fastgpt/global/core/chat/file/utils';
import {
  ChatHistoryItemResSchema,
  type AIChatItemValueItemType,
  type ChatFileStoreValue,
  type ChatItemMiniType,
  type HistoricalAIChatItemType,
  type HistoricalChatItemType,
  type HistoricalToolModuleResponseItemType,
  type HistoricalUserChatItemFileType,
  type ToolModuleResponseItemType,
  type UserChatItemFileItemType,
  type UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import path from 'node:path';
import { getFileMaxSize } from '../../../../common/file/utils';
import {
  extractValidFilenameFromUrl,
  hasValidFileExtension,
  isConcreteFileExtension
} from '../../../../common/file/read/sniff';
import type { FileSource } from '../../../../common/file/read/source';
import {
  createExternalHttpFileSource,
  createS3FileSource,
  materializeFileSource
} from '../../../../common/file/read/source';
import { getLogger, LogCategories } from '../../../../common/logger';
import { S3Buckets } from '../../../../common/s3/config/constants';
import {
  createChatFilePreviewUrlGetter,
  type S3ChatFilePreviewUrlGetter
} from '../../../../common/s3/sources/chat';
import {
  isAuthorizedChatFileS3Key,
  parseChatFileS3Key
} from '../../../../common/s3/sources/chat/key';
import { isSignedDownloadAliasFilename } from '../../../../common/s3/accessLink/url';
import { validateFileUrlDomain } from '../../../../common/security/fileUrlValidator';
import type { RawChatFileValue } from '../../../chat/fileStoreValue';
import {
  parseUrlToChatFileType,
  prepareChatFiles,
  rethrowChatFileReadError,
  type ChatFileInput,
  type PreparedChatFile
} from '../../../chat/file/service';
import {
  isAbsoluteHttpUrl,
  getFileUrlIdentity,
  getFileNameFromUrl,
  selectFileInputs
} from '../../../chat/file/utils';
import { filterWorkflowQueryFiles } from '../../utils/fileLimits';

/** 本次 Workflow 运行已经计算完成的文件限额，Context 和各文件消费者共用。 */
export type WorkflowFileLimits = {
  maxFileAmount: number;
  maxBytesPerFile: number;
};

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);
const WORKFLOW_FILE_URL_EXPIRED_HOURS = 2;

export type WorkflowFileLocator =
  | {
      type: 'chatObject';
      objectKey: string;
    }
  | {
      type: 'externalHttp';
      url: string;
    };

export type WorkflowFileRef = {
  name: string;
  /** 探测文件名（包含识别出的后缀），供链接读取选择解析格式；不覆盖显式显示名称。 */
  filename?: string;
  type: ChatFileTypeEnum;
  modelUrl: string;
  source: WorkflowFileLocator;
};

export type WorkflowFileSourceResult = {
  source: FileSource;
  sourceKind: 'internal' | 'external';
  imageParsePrefix?: string;
};

export type WorkflowFileContext = {
  limits: WorkflowFileLimits;
  /** 原始输入的鉴权、签名和分类；派生 Context 串行检查自身额度，再委托父 Context 鉴权。 */
  register: WorkflowFileRegister;
  resolve: (url: string) => WorkflowFileRef | undefined;
  resolveChatFile: (url: string) => PreparedChatFile | undefined;
  getIdentity: (url: string) => string | undefined;
  resolveInputFile: (file: RawChatFileValue) => WorkflowFileRef | undefined;
  getSource: (target: string | WorkflowFileRef) => Promise<WorkflowFileSourceResult>;
  /** 读取已登记文件或动态公网外链正文；动态外链读取不扩展登记表。 */
  readBuffer: (params: { url: string; signal?: AbortSignal }) => Promise<Buffer>;
  /** 按批次额度准备 URL 文件输入；默认使用当前用户额度，Data URL 必须显式允许。 */
  prepareFiles: (params: {
    files: ChatFileInput[];
    maxFiles?: number;
    allowDataUrl?: boolean;
  }) => Promise<PreparedChatFile[]>;
  /** 只同步登记已校验、已分类的外链，不负责原始输入鉴权、签名或探测，不能创建私有文件权限。 */
  registerExternalFile: (file: PreparedChatFile) => WorkflowFileRef;
  derive: (files: WorkflowFileInput[]) => Promise<WorkflowFileContext>;
};

export type WorkflowFileInput = string | RawChatFileValue;

export type WorkflowFileEntryScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  uid: string;
  chatId: string;
};

export type WorkflowFileRegistrationSource =
  | 'query'
  | 'history'
  | 'variable'
  | 'interactive'
  | 'plugin';

export type WorkflowFileRegister = (params: {
  file: ChatFileStoreValue | UserChatItemFileItemType | HistoricalUserChatItemFileType;
  source: WorkflowFileRegistrationSource;
}) => Promise<WorkflowFileRef | undefined>;

type PrepareWorkflowFileContextParams = {
  query: UserChatItemValueItemType[];
  histories: readonly HistoricalChatItemType[];
  scope: WorkflowFileEntryScope;
  maxFileAmount: number;
  maxBytesPerFile?: number;
  getPreviewUrl?: S3ChatFilePreviewUrlGetter;
  /** 可选：HTTP 入口导出的跨进程授权文件清单，供 Worker 侧二次校验并复用外链元数据。 */
  authorizedManifest?: readonly AuthorizedFileManifestItem[];
};

export type WorkflowFilePreviewUrlGetter = ((key: string) => Promise<string>) & {
  preload?: (items: readonly { key: string }[]) => Promise<void>;
};

export type PreparedWorkflowFileContext = {
  fileContext: WorkflowFileContext;
  getPreviewUrl: WorkflowFilePreviewUrlGetter;
  query: UserChatItemValueItemType[];
  histories: ChatItemMiniType[];
};

/**
 * 根和派生 Context 共用的文件操作实现。
 * 通过实际接收者读取当前登记表和限额，不依赖 AsyncLocalStorage；派生、装饰后的 Context
 * 仍使用自身权限范围。保留批次显式额度，不在能力迁移时额外改变准入规则。
 */
const fileOperations: Pick<WorkflowFileContext, 'readBuffer' | 'prepareFiles' | 'derive'> = {
  async readBuffer(this: WorkflowFileContext, { url, signal = new AbortController().signal }) {
    const ref = this.resolve(url);
    const sourceResult = ref
      ? await this.getSource(ref)
      : {
          source: createExternalHttpFileSource({
            url,
            maxSizeBytes: this.limits.maxBytesPerFile,
            metadata: {}
          })
        };
    return (await materializeFileSource(sourceResult.source, { signal })).buffer;
  },
  prepareFiles(this: WorkflowFileContext, { files, maxFiles, allowDataUrl = false }) {
    return prepareChatFiles({
      files,
      maxFiles: maxFiles ?? this.limits.maxFileAmount,
      fileContext: this,
      allowDataUrl
    });
  },
  derive(this: WorkflowFileContext, files) {
    return createDerivedWorkflowFileContext({ parent: this, files });
  }
};

/**
 * 根和 Child 共用的文件登记表。每次创建独立索引，相同 identity 始终复用首个 Ref。
 * 统一维护 URL 别名、私有 key 查询和聊天文件转换；仅接收上层已授权/已分类的 Ref，
 * 不负责鉴权、网络探测或父子继承，避免登记表扩大文件可见范围。
 */
const createWorkflowFileRegistry = () => {
  const byRuntimeUrl = new Map<string, WorkflowFileRef>();
  const byIdentity = new Map<string, WorkflowFileRef>();
  const refIdentity = new WeakMap<WorkflowFileRef, string>();

  const register = ({
    ref,
    identity,
    aliases = []
  }: {
    ref: WorkflowFileRef;
    identity: string;
    aliases?: string[];
  }) => {
    const registered = byIdentity.get(identity) ?? ref;
    byIdentity.set(identity, registered);
    refIdentity.set(registered, identity);
    byRuntimeUrl.set(registered.modelUrl, registered);
    aliases.forEach((url) => byRuntimeUrl.set(url, registered));
    return registered;
  };
  const resolve = (url: string) => byRuntimeUrl.get(url) ?? byIdentity.get(getFileUrlIdentity(url));
  const resolveInputFile = (file: RawChatFileValue) => {
    const key = 'key' in file && typeof file.key === 'string' ? file.key : undefined;
    // 私有 key 优先，不能通过冲突 URL 回退到另一份授权文件。
    if (key) return byIdentity.get(`chat:${key}`);
    return typeof file.url === 'string' ? resolve(file.url) : undefined;
  };
  const resolveChatFile = (url: string): PreparedChatFile | undefined => {
    const ref = resolve(url);
    if (!ref) return;
    return {
      type: ref.type,
      name: ref.name,
      ...(ref.filename ? { filename: ref.filename } : {}),
      ...(ref.source.type === 'chatObject' ? { key: ref.source.objectKey } : {}),
      url: ref.modelUrl
    };
  };
  const getIdentity = (url: string) => {
    const ref = resolve(url);
    return ref ? refIdentity.get(ref) : undefined;
  };
  /** 外链已经过准备流程校验与分类；这里只同步登记，不创建私有文件权限。 */
  const registerExternalFile: WorkflowFileContext['registerExternalFile'] = (file) =>
    register({
      ref: {
        name: file.name || getFileNameFromUrl(file.url) || 'file',
        ...(file.filename ? { filename: file.filename } : {}),
        type: file.type,
        modelUrl: file.url,
        source: { type: 'externalHttp', url: file.url }
      },
      identity: getFileUrlIdentity(file.url),
      aliases: [file.url]
    });

  return {
    register,
    getByIdentity: (identity: string) => byIdentity.get(identity),
    getRefIdentity: (ref: WorkflowFileRef) => refIdentity.get(ref),
    hasRef: (ref: WorkflowFileRef) => refIdentity.has(ref),
    getFileCount: () => byIdentity.size,
    context: {
      resolve,
      resolveInputFile,
      resolveChatFile,
      getIdentity,
      registerExternalFile
    }
  };
};

/** 区分显式显示名与分类器回落的完整 URL：无有效显示名时用路径 basename 兜底，避免含长查询串的完整 URL 或短链凭证进入 ref.name。 */
const resolveExternalDisplayName = (params: {
  explicitName?: string;
  fallbackName?: string;
  parsedName?: string;
  parsedFilename?: string;
  url: string;
}) => {
  const isAlias = (name: string) =>
    isSignedDownloadAliasFilename({ url: params.url, filename: name });
  const explicit = params.explicitName?.trim();
  if (explicit && !isAlias(explicit)) return explicit;
  const candidates = [params.fallbackName, params.parsedName, getFileNameFromUrl(params.url)];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed && !isAbsoluteHttpUrl(trimmed) && !isAlias(trimmed)) return trimmed;
  }
  return params.parsedFilename?.trim() || 'file';
};

/** 优先按「显示名有效后缀 → 原 URL 有效后缀 → 探测有效后缀」锁定解析名；均无有效后缀时允许前置探测补充。 */
const createWorkflowExternalFileSource = ({
  url,
  name,
  filename: inferredFilename,
  maxSizeBytes
}: {
  url: string;
  name: string;
  filename?: string;
  maxSizeBytes: number;
}) => {
  const trimmedName = name.trim();
  const isUrlName = isAbsoluteHttpUrl(trimmedName);
  const isOpaqueInferredFallback = Boolean(
    inferredFilename &&
    trimmedName === inferredFilename &&
    !isConcreteFileExtension(inferredFilename)
  );
  const validDisplayFilename = isUrlName
    ? extractValidFilenameFromUrl(trimmedName)
    : !isOpaqueInferredFallback && hasValidFileExtension({ url, filename: trimmedName })
      ? trimmedName
      : undefined;
  const validInferredFilename =
    inferredFilename &&
    hasValidFileExtension({ url, filename: inferredFilename }) &&
    isConcreteFileExtension(inferredFilename)
      ? inferredFilename
      : undefined;
  const resolvedFilename =
    validDisplayFilename || extractValidFilenameFromUrl(url) || validInferredFilename;

  const fallbackFilename = (() => {
    if (resolvedFilename) return resolvedFilename;
    if (inferredFilename && !path.extname(inferredFilename)) return inferredFilename;
    const raw = isUrlName
      ? (getFileNameFromUrl(trimmedName) ?? 'file')
      : trimmedName || getFileNameFromUrl(url) || 'file';
    const isAlias = isSignedDownloadAliasFilename({
      url: isUrlName ? trimmedName : url,
      filename: raw
    });
    return isAlias || path.extname(raw) ? 'file' : raw;
  })();

  return createExternalHttpFileSource({
    url,
    maxSizeBytes,
    // 有效后缀（显示名/原 URL/前置探测）直接信任，无有效后缀（含伪后缀/动态脚本）允许前置有限探测补充。
    trustMetadataFilename: Boolean(resolvedFilename),
    metadata: { filename: fallbackFilename }
  });
};

const decodeMetadataFilename = (value?: string) => {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const sanitizeMetadataFilename = (value?: string) => {
  if (!value) return '';
  const safeName = path.basename(value.replace(/\\/g, '/')).trim();
  return safeName && safeName !== '.' && safeName !== '..' ? safeName : '';
};

const getChatImageParsePrefix = (objectKey: string) => {
  const extension = path.extname(objectKey);
  return `${objectKey.slice(0, extension ? -extension.length : undefined)}-parsed`;
};

/**
 * 根据 Child 实际文件输入创建隔离 Context。
 *
 * 父 Context 命中的文件继承其可信 Ref；未命中的绝对外链以最多 5 并发在 Child 内准备。
 * Parent 进程提前准备的文件可登记在 Parent，Child 仅继承此次选中的输入。
 * 私有 key 只能从父 Context 继承，禁止通过 URL 结构或未知 key 推断内部对象权限。
 * 返回完整登记能力；新增输入串行占用当前额度，父 Context 完成根级鉴权后再加入本地登记表。
 */
const createDerivedWorkflowFileContext = async ({
  parent,
  files
}: {
  parent: WorkflowFileContext;
  files: WorkflowFileInput[];
}): Promise<WorkflowFileContext> => {
  if (typeof parent.register !== 'function') {
    throw new Error('Workflow file registration is unavailable');
  }
  const registry = createWorkflowFileRegistry();
  const inheritedRefs = new WeakSet<WorkflowFileRef>();
  const { resolve } = registry.context;
  let registrationQueue = Promise.resolve();

  const fileContext: WorkflowFileContext = {
    limits: parent.limits,
    ...registry.context,
    ...fileOperations,
    register: (params) => {
      // 同一 Child 的额度检查和新增登记串行执行，避免并发输入同时占用最后一个名额。
      const registration = registrationQueue.then(async () => {
        const existingRef = registry.context.resolveInputFile({
          ...params.file,
          url:
            'url' in params.file && typeof params.file.url === 'string'
              ? params.file.url
              : undefined
        });
        if (existingRef) return existingRef;
        if (registry.getFileCount() >= Math.max(parent.limits.maxFileAmount, 0)) return;

        const ref = await parent.register(params);
        if (!ref) return;
        const identity = parent.getIdentity(ref.modelUrl);
        if (!identity) throw new Error('Parent workflow file identity is unavailable');
        const originalUrl = 'url' in params.file ? params.file.url : undefined;
        const registeredRef = registry.register({
          ref,
          identity,
          aliases: isAbsoluteHttpUrl(originalUrl) ? [originalUrl] : []
        });
        inheritedRefs.add(registeredRef);
        return registeredRef;
      });
      // 拒绝不占额度，也不能让队列中的后续输入一直跟随同一次失败。
      registrationQueue = registration.then(
        () => undefined,
        () => undefined
      );
      return registration;
    },
    getSource: async (target) => {
      const ref = typeof target === 'string' ? resolve(target) : target;
      if (!ref || !registry.hasRef(ref)) {
        throw new UserError('Workflow file is not selected for the child context');
      }
      if (inheritedRefs.has(ref)) return parent.getSource(ref);
      if (ref.source.type !== 'externalHttp') {
        throw new UserError('Child workflow private file must be inherited from parent context');
      }

      return {
        source: createWorkflowExternalFileSource({
          url: ref.source.url,
          maxSizeBytes: parent.limits.maxBytesPerFile,
          name: ref.name,
          filename: ref.filename
        }),
        sourceKind: 'external'
      };
    }
  };

  // 先完成继承与准入校验，再批量准备新外链，避免逐文件等待网络。
  const externalFiles: ChatFileInput[] = [];
  for (const file of files) {
    const inputUrl = typeof file === 'string' ? file : 'url' in file ? file.url : undefined;
    const fileKey =
      typeof file === 'string' || !('key' in file) || typeof file.key !== 'string'
        ? undefined
        : file.key;
    // key 是私有文件的可信身份。对象携带 key 时不能用冲突 URL 降级命中父 Ref。
    const parentRef =
      fileKey && typeof file !== 'string'
        ? parent.resolveInputFile(file)
        : inputUrl
          ? parent.resolve(inputUrl)
          : undefined;

    if (parentRef) {
      const identity = parent.getIdentity(parentRef.modelUrl);
      if (!identity) throw new UserError('Parent workflow file identity is unavailable');
      const inheritedRef = registry.register({
        ref: parentRef,
        identity,
        aliases: inputUrl && isAbsoluteHttpUrl(inputUrl) ? [inputUrl] : []
      });
      inheritedRefs.add(inheritedRef);
      continue;
    }

    if (fileKey) {
      throw new UserError('Child workflow private file is not registered in the parent context');
    }
    if (!isAbsoluteHttpUrl(inputUrl) || !validateFileUrlDomain(inputUrl)) {
      throw new UserError('Invalid child workflow file URL');
    }

    externalFiles.push({
      url: inputUrl,
      ...(typeof file !== 'string' ? { name: file.name, type: file.type } : {})
    });
  }

  // 上层已选择 Child 输入；统一准备内部按身份去重，并以最多 5 并发完成分类和登记。
  await prepareChatFiles({ files: externalFiles, maxFiles: externalFiles.length, fileContext });
  return fileContext;
};

/**
 * 在 Worker 或本机入口基于跨进程授权清单构建 `WorkflowFileContext`（单一事实源）。
 *
 * - S3 `chatObject` 清单项在构造阶段仅做 `scope` 校验与元数据预登记，**绝不提前调用 S3 签发预签名 URL**；
 * - 仅在真正需要 `modelUrl`（调用 `register` / `getPreviewUrl`）时按 key 懒签发并请求级缓存；
 * - 外链仅在清单携带已决 `fileType`（`image / audio / video / document`）时于 `register` 阶段直接复用，跳过重复外部探测；未决或旧版 `unknown` / `file` 仍放行进入 `parseUrlToChatFileType` 探测；
 * - `getSource` 对已授权 `chatObject` 直接走私有 S3 内部流读取。
 */
export const fromAuthorizedManifest = ({
  manifest = [],
  scope,
  limits,
  getPreviewUrl: getPreviewUrlInput = createChatFilePreviewUrlGetter({
    expiredHours: WORKFLOW_FILE_URL_EXPIRED_HOURS
  })
}: {
  manifest?: readonly AuthorizedFileManifestItem[];
  scope: WorkflowFileEntryScope;
  limits: WorkflowFileLimits;
  getPreviewUrl?: S3ChatFilePreviewUrlGetter;
}): {
  fileContext: WorkflowFileContext;
  getPreviewUrl: WorkflowFilePreviewUrlGetter;
} => {
  const registry = createWorkflowFileRegistry();
  const { resolve } = registry.context;
  const previewUrlCache = new Map<string, Promise<string>>();
  const manifestExternalByIdentity = new Map<
    string,
    Extract<AuthorizedFileManifestItem, { sourceType: 'externalHttp' }>
  >();

  for (const item of manifest) {
    if (item.sourceType === 'chatObject') {
      if (!isAuthorizedChatFileS3Key({ key: item.objectKey, ...scope })) {
        throw new UserError('Workflow file manifest contains unauthorized object key');
      }
      continue;
    }
    if (!isAbsoluteHttpUrl(item.url) || !validateFileUrlDomain(item.url)) {
      continue;
    }
    const identity = getFileUrlIdentity(item.url);
    if (!manifestExternalByIdentity.has(identity)) {
      manifestExternalByIdentity.set(identity, item);
    }
  }

  const assertAuthorizedKey = (key: string) => {
    if (!isAuthorizedChatFileS3Key({ key, ...scope })) {
      throw new UserError('Workflow file key does not belong to the current workflow');
    }
  };

  const getPreviewUrl: WorkflowFilePreviewUrlGetter = async (key: string) => {
    assertAuthorizedKey(key);

    const cached = previewUrlCache.get(key);
    if (cached) return cached;

    const previewUrlPromise = getPreviewUrlInput(key).then((url) => {
      if (!isAbsoluteHttpUrl(url)) {
        throw new Error('Workflow file signer must return an absolute HTTP(S) URL');
      }
      return url;
    });
    previewUrlCache.set(key, previewUrlPromise);
    return previewUrlPromise;
  };
  if (getPreviewUrlInput.preload) {
    getPreviewUrl.preload = async (items) => {
      // 严禁把未授权 key 透传给底层存储预热，避免跨会话 S3 HEAD 探测或越权写入下载别名；
      // 统一按不带 filename 的 `{ key }` 预热，确保与 `getPreviewUrlInput(key)` 的缓存键严格对齐。
      const authorizedKeys = Array.from(
        new Set(
          items
            .map((item) => item.key)
            .filter(
              (key) =>
                Boolean(key) &&
                !previewUrlCache.has(key) &&
                isAuthorizedChatFileS3Key({ key, ...scope })
            )
        )
      );
      if (authorizedKeys.length === 0) return;

      await getPreviewUrlInput.preload!(authorizedKeys.map((key) => ({ key })));
    };
  }

  const registerInputFile: WorkflowFileRegister = async ({ file, source }) => {
    const originalUrl = 'url' in file && typeof file.url === 'string' ? file.url : undefined;
    const fileKey =
      'key' in file && typeof file.key === 'string' && file.key ? file.key : undefined;
    const resolvedFile = await (async () => {
      if (fileKey) {
        if (source === 'history' && !isAuthorizedChatFileS3Key({ key: fileKey, ...scope })) {
          logger.warn('Skip unauthorized workflow history file', { key: fileKey });
          return;
        }
        assertAuthorizedKey(fileKey);
        const modelUrl = await (async () => {
          try {
            return await getPreviewUrl(fileKey);
          } catch (error) {
            // 历史消息中已过期/缺失的文件不应阻断新轮次对话；当前输入文件则原样抛出可读过期提示。
            if (source === 'history' && isChatFileExpiredError(error)) {
              logger.warn('Skip unavailable workflow history file', {
                key: fileKey,
                message: error instanceof Error ? error.message : String(error)
              });
              return;
            }
            throw error;
          }
        })();
        if (!modelUrl) return;

        return {
          identity: `chat:${fileKey}`,
          modelUrl,
          fileSource: {
            type: 'chatObject' as const,
            objectKey: fileKey
          }
        };
      }

      const fileUrl = originalUrl?.trim();
      if (!isAbsoluteHttpUrl(fileUrl) || !validateFileUrlDomain(fileUrl)) {
        if (source === 'query') {
          throw new UserError('Invalid workflow file URL');
        }
        if (source === 'history') {
          logger.warn('Skip unavailable workflow history file', { url: fileUrl });
          return;
        }
        throw new UserError(`Invalid workflow ${source} file URL`);
      }

      return {
        identity: getFileUrlIdentity(fileUrl),
        modelUrl: fileUrl,
        fileSource: {
          type: 'externalHttp' as const,
          url: fileUrl
        }
      };
    })();

    if (!resolvedFile) return;
    const { identity, modelUrl, fileSource } = resolvedFile;

    const aliases = [modelUrl, ...(isAbsoluteHttpUrl(originalUrl) ? [originalUrl] : [])];

    if (fileSource.type === 'externalHttp') {
      const canonicalUrl = identity.slice('external:'.length);
      const reuseRegisteredRef = () => {
        const candidate =
          (canonicalUrl !== modelUrl ? resolve(canonicalUrl) : undefined) ?? resolve(modelUrl);
        const registeredRef = candidate && (resolve(candidate.modelUrl) ?? candidate);
        if (!registeredRef) return;
        return registry.register({
          ref: registeredRef,
          identity: registry.getRefIdentity(registeredRef) ?? identity,
          aliases
        });
      };
      const existingRef = reuseRegisteredRef();
      if (existingRef) return existingRef;

      const manifestItem = manifestExternalByIdentity.get(identity);
      // 仅已决分类可直接短路复用；缺失、unknown 或滚动升级期旧节点写入的 file 均须进入探测，且不把兜底名传给探测器。
      const resolved =
        manifestItem && isChatFileResolvedType(manifestItem.fileType)
          ? { type: manifestItem.fileType, filename: manifestItem.filename }
          : await parseUrlToChatFileType({
              url: modelUrl,
              name: file.name,
              type: file.type,
              fileContext
            });
      if (!resolved) return;
      return (
        reuseRegisteredRef() ??
        registry.register({
          ref: {
            name: resolveExternalDisplayName({
              explicitName: file.name,
              fallbackName: manifestItem?.name,
              parsedName: 'name' in resolved ? resolved.name : undefined,
              parsedFilename: resolved.filename,
              url: modelUrl
            }),
            ...(resolved.filename ? { filename: resolved.filename } : {}),
            type: resolved.type,
            modelUrl,
            source: fileSource
          },
          identity,
          aliases
        })
      );
    }

    const existingRef = registry.getByIdentity(identity);
    if (existingRef) return registry.register({ ref: existingRef, identity, aliases });

    // 私有文件缺名（如聊天协议 image_url 仅保留 key）时，复用预览签发阶段解析出的原始文件名。
    const resolvedName =
      file.name?.trim() ||
      sanitizeMetadataFilename(getPreviewUrlInput.getResolvedFilename?.(fileSource.objectKey)) ||
      path.basename(fileSource.objectKey) ||
      'file';

    // 私有文件按可信 key 推断，不对签名下载链接发起外部 HEAD 请求。
    const parsedFile = await parseUrlToChatFileType({
      url: fileSource.objectKey,
      type: file.type,
      name: resolvedName,
      fileContext
    });
    // register 同步复用首个 Ref，覆盖类型推断期间另一调用已完成登记的情况。
    return registry.register({
      ref: {
        name: resolvedName,
        type: parsedFile?.type ?? file.type,
        modelUrl,
        source: fileSource
      },
      identity,
      aliases
    });
  };

  const getSource = async (target: string | WorkflowFileRef): Promise<WorkflowFileSourceResult> => {
    const ref = typeof target === 'string' ? resolve(target) : target;
    if (!ref || !registry.hasRef(ref)) {
      throw new UserError('Workflow file is not registered in the current context');
    }

    if (ref.source.type === 'chatObject') {
      const bucket = global.s3BucketMap?.[S3Buckets.private];
      if (!bucket) throw new Error('Private S3 bucket is not initialized');
      const objectKey = ref.source.objectKey;

      const metadata = await bucket.client
        .getObjectMetadata({ key: objectKey })
        .catch(rethrowChatFileReadError);
      const sizeBytes = metadata?.contentLength;
      if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
        throw new Error('Workflow file object has invalid metadata');
      }
      const filename =
        decodeMetadataFilename(metadata.metadata?.originFilename) ||
        ref.name ||
        path.basename(objectKey);

      return {
        source: createS3FileSource({
          sizeBytes,
          metadata: {
            filename,
            contentType: metadata.contentType
          },
          getStream: async (signal, range) => {
            const response = await bucket.client
              .downloadObject({
                key: objectKey,
                ...(range ? { range } : {}),
                abortSignal: signal
              })
              .catch(rethrowChatFileReadError);
            if (!response.body) throw new Error('Workflow file object has no body');
            return response.body;
          }
        }),
        sourceKind: 'internal',
        imageParsePrefix: getChatImageParsePrefix(objectKey)
      };
    }

    return {
      source: createWorkflowExternalFileSource({
        url: ref.source.url,
        maxSizeBytes: limits.maxBytesPerFile,
        name: ref.name,
        filename: ref.filename
      }),
      sourceKind: 'external'
    };
  };

  const fileContext: WorkflowFileContext = {
    limits,
    register: registerInputFile,
    ...registry.context,
    ...fileOperations,
    getSource
  };

  return {
    fileContext,
    getPreviewUrl
  };
};

/**
 * 在 Workflow 请求入口校验并登记 query/history 文件。
 *
 * 底层直接复用 `fromAuthorizedManifest` 构建唯一文件上下文与懒签发缓存，
 * 返回新的运行态 query/histories，不修改调用方数据。
 */
export const prepareWorkflowFileContext = async ({
  query,
  histories,
  scope,
  maxFileAmount,
  maxBytesPerFile = getFileMaxSize(),
  getPreviewUrl: getPreviewUrlInput,
  authorizedManifest
}: PrepareWorkflowFileContextParams): Promise<PreparedWorkflowFileContext> => {
  const { fileContext, getPreviewUrl } = fromAuthorizedManifest({
    manifest: authorizedManifest,
    scope,
    limits: {
      maxFileAmount,
      maxBytesPerFile
    },
    getPreviewUrl: getPreviewUrlInput
  });

  const prepareFile = async (
    file: HistoricalUserChatItemFileType,
    source: 'query' | 'history'
  ): Promise<UserChatItemFileItemType | undefined> => {
    const ref = await fileContext.register({ file, source });
    if (ref)
      return {
        ...file,
        name: ref.name,
        type: ref.type,
        url: ref.modelUrl
      };
  };

  const narrowHistoricalTool = (
    tool: HistoricalToolModuleResponseItemType
  ): ToolModuleResponseItemType => ({
    ...tool,
    id: tool.id ?? '',
    toolName: tool.toolName ?? '',
    toolAvatar: tool.toolAvatar ?? '',
    params: tool.params ?? '',
    functionName: tool.functionName ?? ''
  });

  const narrowHistoricalAIItem = (history: HistoricalAIChatItemType): ChatItemMiniType => {
    const { userGoodFeedback, userBadFeedback, responseData, value, ...rest } = history;
    const narrowedResponseData = Array.isArray(responseData)
      ? responseData.flatMap((entry) => {
          const parsed = ChatHistoryItemResSchema.safeParse(entry);
          return parsed.success ? [parsed.data] : [];
        })
      : undefined;

    return {
      ...rest,
      ...(typeof userGoodFeedback === 'string' ? { userGoodFeedback } : {}),
      ...(typeof userBadFeedback === 'string' ? { userBadFeedback } : {}),
      ...(narrowedResponseData !== undefined ? { responseData: narrowedResponseData } : {}),
      value: value.map((entry): AIChatItemValueItemType => {
        const { tool, tools, ...restEntry } = entry;
        return {
          ...restEntry,
          ...(tool !== undefined ? { tool: tool ? narrowHistoricalTool(tool) : null } : {}),
          ...(tools !== undefined ? { tools: tools ? tools.map(narrowHistoricalTool) : null } : {})
        };
      })
    };
  };

  const filteredQuery = filterWorkflowQueryFiles({ query, maxFileAmount });
  const queryFileKeys = filteredQuery.flatMap((item) =>
    item.file && typeof item.file.key === 'string' && item.file.key ? [item.file.key] : []
  );
  // 仅当 query 内全部私有 key 均已授权时才批量预热；存在越权 key 时由下方 register 立即拒绝，不产生多余 S3/DB IO。
  if (
    queryFileKeys.length > 0 &&
    queryFileKeys.every((key) => isAuthorizedChatFileS3Key({ key, ...scope }))
  ) {
    await getPreviewUrl.preload?.(queryFileKeys.map((key) => ({ key })));
  }

  const preparedQuery: UserChatItemValueItemType[] = await Promise.all(
    filteredQuery.map(async (item) => {
      if (!item.file) return { ...item };

      const file = await prepareFile(item.file, 'query');
      if (!file) throw new UserError('Workflow query file is unavailable');
      return { ...item, file };
    })
  );

  // 先同步完成历史消息的额度筛选并收集待签发 key，再一次性批量预签发，最后并行登记。
  const historyPlans = histories.map((history) => {
    if (history.obj === ChatRoleEnum.AI) {
      return { kind: 'ai' as const, history };
    }
    if (history.obj !== ChatRoleEnum.Human) {
      return { kind: 'other' as const, history };
    }
    // 历史按文件身份去重后计额度，避免重复 key 或 URL 别名挤掉其它文件；保留文本原始顺序。
    const selectedFiles = selectFileInputs({
      files: history.value.flatMap((item, index) =>
        item.file ? [{ file: item.file, index }] : []
      ),
      maxFiles: maxFileAmount,
      getIdentity: ({ file }) => {
        if (file.key) return `chat:${file.key}`;
        const fileUrl = typeof file.url === 'string' ? file.url : '';
        return fileContext.getIdentity(fileUrl) ?? getFileUrlIdentity(fileUrl);
      }
    });
    const selectedFileIndexes = new Set(selectedFiles.map(({ index }) => index));
    const selectedValues = history.value.filter(
      (item, index) => !item.file || selectedFileIndexes.has(index)
    );
    return { kind: 'human' as const, history, selectedValues };
  });

  const historyFileKeys = historyPlans.flatMap((plan) =>
    plan.kind === 'human'
      ? plan.selectedValues.flatMap((entry) =>
          entry.file && typeof entry.file.key === 'string' && entry.file.key ? [entry.file.key] : []
        )
      : []
  );
  if (historyFileKeys.length > 0) {
    await getPreviewUrl.preload?.(historyFileKeys.map((key) => ({ key })));
  }

  const preparedHistories: ChatItemMiniType[] = await Promise.all(
    historyPlans.map(async (plan): Promise<ChatItemMiniType> => {
      if (plan.kind === 'ai') {
        return narrowHistoricalAIItem(plan.history);
      }
      if (plan.kind === 'other') {
        return { ...plan.history };
      }

      const value = await Promise.all(
        plan.selectedValues.map(async (entry): Promise<UserChatItemValueItemType | undefined> => {
          const { text, file, ...restEntry } = entry;
          const narrowedBase: UserChatItemValueItemType = {
            ...restEntry,
            ...(text ? { text } : {})
          };
          if (!file) {
            return narrowedBase;
          }

          const preparedFile = await prepareFile(file, 'history');
          return preparedFile ? { ...narrowedBase, file: preparedFile } : undefined;
        })
      );

      return {
        ...plan.history,
        value: value.filter((item): item is UserChatItemValueItemType => item !== undefined)
      };
    })
  );

  return {
    getPreviewUrl,
    fileContext,
    query: preparedQuery,
    histories: preparedHistories
  };
};

/** 筛选并复制 Child 的实际输入，准备隔离文件登记表；显式接收父 Context，不读取或激活 ALS。 */
export const prepareDerivedWorkflowFileContext = async ({
  parent: parentFileContext,
  query = [],
  histories = [],
  files
}: {
  parent: WorkflowFileContext;
  query?: UserChatItemValueItemType[];
  histories?: ChatItemMiniType[];
  files: WorkflowFileInput[];
}) => {
  /**
   * 为 Child 运行创建独立的聊天输入引用。
   *
   * Child 不会修改这些输入，但在父子运行边界复制消息、value 及其常用嵌套字段，可以避免
   * 后续节点实现意外原地写入时污染 Parent 的 query/history。
   */
  const cloneChildChatInputs = ({
    query,
    histories
  }: {
    query: UserChatItemValueItemType[];
    histories: ChatItemMiniType[];
  }) => {
    const cloneValue = <Value extends ChatItemMiniType['value'][number]>(value: Value): Value =>
      ({
        ...value,
        ...('text' in value && value.text ? { text: { ...value.text } } : {}),
        ...('file' in value && value.file ? { file: { ...value.file } } : {})
      }) as Value;

    return {
      query: query.map((item) => cloneValue(item)),
      histories: histories.map((history) => ({
        ...history,
        value: history.value.map((value) => cloneValue(value))
      })) as ChatItemMiniType[]
    };
  };
  /** 为 Child 返回独立的文件对象引用，字符串 URL 作为不可变值直接复用。 */
  const cloneChildFile = (file: WorkflowFileInput): WorkflowFileInput =>
    typeof file === 'string' ? file : { ...file };
  const cloneChildFiles = <File extends WorkflowFileInput>(files: File[]): File[] =>
    files.map((file) => cloneChildFile(file) as File);

  const maxFileAmount = Math.max(parentFileContext.limits.maxFileAmount, 0);
  const seenFileIdentities = new Set<string>();
  const acceptedFileIdentities = new Set<string>();
  const rejectedFileIdentities = new Set<string>();
  const selectedFiles: WorkflowFileInput[] = [];

  const getFileIdentity = (file: WorkflowFileInput) => {
    const parentRef =
      typeof file === 'string'
        ? parentFileContext.resolve(file)
        : parentFileContext.resolveInputFile(file);

    if (parentRef) return parentFileContext.getIdentity(parentRef.modelUrl);
    if (typeof file === 'string') return getFileUrlIdentity(file.trim());
    if ('key' in file && typeof file.key === 'string') return `key:${file.key}`;
    if (typeof file.url === 'string') return getFileUrlIdentity(file.url.trim());
  };

  const selectFile = (file: WorkflowFileInput) => {
    const identity = getFileIdentity(file);
    if (identity && seenFileIdentities.has(identity)) {
      return acceptedFileIdentities.has(identity);
    }
    if (identity) seenFileIdentities.add(identity);

    if (selectedFiles.length >= maxFileAmount) {
      if (identity) rejectedFileIdentities.add(identity);
      return false;
    }

    selectedFiles.push(file);
    if (identity) acceptedFileIdentities.add(identity);
    return true;
  };

  const selectedQuery = query.filter((item) => !item.file || selectFile(item.file));

  // 显式变量和节点输入优先于历史文件，避免旧历史占满 Child 的当前输入额度。
  files.forEach(selectFile);

  // 选择阶段从新到旧扫描历史；输出仍保持原有消息和值顺序。
  for (let historyIndex = histories.length - 1; historyIndex >= 0; historyIndex -= 1) {
    const history = histories[historyIndex];
    if (history.obj !== ChatRoleEnum.Human) continue;
    for (let valueIndex = history.value.length - 1; valueIndex >= 0; valueIndex -= 1) {
      const value = history.value[valueIndex];
      if ('file' in value && value.file) selectFile(value.file);
    }
  }

  const isSelectedFile = (file: WorkflowFileInput) => {
    const identity = getFileIdentity(file);
    return identity ? acceptedFileIdentities.has(identity) : false;
  };
  const selectedHistories = histories.map((history) =>
    history.obj === ChatRoleEnum.Human
      ? {
          ...history,
          value: history.value.filter(
            (value) => !('file' in value) || !value.file || isSelectedFile(value.file)
          )
        }
      : history
  );
  const { query: filteredQuery, histories: filteredHistories } = cloneChildChatInputs({
    query: selectedQuery,
    histories: selectedHistories
  });
  const childFileContext = await parentFileContext.derive(selectedFiles);
  // 直接查询 Child 登记表，后续新增输入也能参与筛选；不维护另一份易失步的可见文件列表。
  const filterFiles = <File extends WorkflowFileInput>(inputFiles: File[]) =>
    cloneChildFiles(
      inputFiles.filter((file) =>
        typeof file === 'string'
          ? Boolean(childFileContext.resolve(file))
          : Boolean(childFileContext.resolveInputFile(file))
      )
    );

  const resolveInputFile = async (file: ChatFileStoreValue) => {
    const ref = childFileContext.resolveInputFile(file);
    if (ref) return ref.modelUrl;
    if (rejectedFileIdentities.has(getFileIdentity(file) ?? '')) return;
    throw new UserError('Child workflow file is not selected in its file context');
  };

  /** 子流程消息同步使用登记后的类型，避免历史消息仍携带兜底 file。 */
  const resolveMessageFile = (file: UserChatItemFileItemType) => {
    const ref = childFileContext.resolveInputFile(file);
    return ref ? { ...file, name: ref.name, type: ref.type, url: ref.modelUrl } : file;
  };
  const preparedQuery = filteredQuery.map((item) =>
    item.file ? { ...item, file: resolveMessageFile(item.file) } : item
  );
  const preparedHistories = filteredHistories.map((message): ChatItemMiniType => {
    if (message.obj !== ChatRoleEnum.Human) return message;
    return {
      ...message,
      value: message.value.map((item) =>
        item.file ? { ...item, file: resolveMessageFile(item.file) } : item
      )
    };
  });

  return {
    fileContext: childFileContext,
    resolveInputFile,
    query: preparedQuery,
    histories: preparedHistories,
    filterFiles
  };
};

const isPlainObjectRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === 'object' && val !== null && !Array.isArray(val);

const VALID_CHAT_FILE_TYPES = new Set<string>(Object.values(ChatFileTypeEnum));

/** 仅已决分类（image / audio / video / document）写入跨进程清单，未决 unknown 与旧版 file 留空由 Worker 探测。 */
const normalizeManifestFileType = (value: unknown): ChatFileTypeEnum | undefined =>
  isChatFileResolvedType(value) ? value : undefined;

const MAX_MANIFEST_WALK_DEPTH = 16;

/**
 * 在 HTTP 入队前导出跨进程文件授权清单，统一覆盖 `query` / `histories` / `variables` / `checkpoint`。
 *
 * 仅序列化已校验归属的 S3 `objectKey` 与外链元数据，绝不提前签发或落盘临时预签名 URL，
 * 由 Worker 消费时按需懒签发。
 */
export const exportAuthorizedManifest = ({
  query = [],
  histories = [],
  variables,
  checkpoint,
  interruptAnswers,
  scope
}: {
  query?: readonly UserChatItemValueItemType[];
  histories?: readonly HistoricalChatItemType[];
  variables?: Record<string, unknown>;
  checkpoint?: unknown;
  interruptAnswers?: unknown;
  scope: WorkflowFileEntryScope;
}): AuthorizedFileManifestItem[] => {
  const byIdentity = new Map<string, AuthorizedFileManifestItem>();

  const recordCandidate = ({
    key,
    url,
    name,
    filename,
    type,
    strict
  }: {
    key?: string;
    url?: string;
    name?: string;
    filename?: string;
    type?: unknown;
    strict: boolean;
  }) => {
    const fileType = normalizeManifestFileType(type);
    if (key) {
      if (!isAuthorizedChatFileS3Key({ key, ...scope })) {
        if (strict) {
          throw new UserError('Workflow file key does not belong to the current workflow');
        }
        logger.warn('Skip unauthorized workflow manifest file key', { key });
        return;
      }
      const identity = `chat:${key}`;
      if (!byIdentity.has(identity)) {
        byIdentity.set(identity, {
          sourceType: 'chatObject',
          objectKey: key,
          ...(name ? { name } : {}),
          ...(filename ? { filename } : {}),
          ...(fileType ? { fileType } : {})
        });
      }
      return;
    }

    if (url && isAbsoluteHttpUrl(url)) {
      if (!validateFileUrlDomain(url)) {
        if (strict) {
          throw new UserError('Invalid workflow file URL');
        }
        return;
      }
      const identity = getFileUrlIdentity(url);
      if (!byIdentity.has(identity)) {
        byIdentity.set(identity, {
          sourceType: 'externalHttp',
          url,
          ...(name ? { name } : {}),
          ...(filename ? { filename } : {}),
          ...(fileType ? { fileType } : {})
        });
      }
    }
  };

  // 1. 扫描本轮 query 文件（严格校验）
  for (const item of query) {
    if (!item?.file) continue;
    recordCandidate({
      key: typeof item.file.key === 'string' && item.file.key ? item.file.key : undefined,
      url: typeof item.file.url === 'string' ? item.file.url : undefined,
      name: typeof item.file.name === 'string' ? item.file.name : undefined,
      type: item.file.type,
      strict: true
    });
  }

  // 2. 扫描历史对话文件（历史含不可用文件时沿用跳过策略）
  for (const history of histories) {
    if (!history || history.obj !== ChatRoleEnum.Human || !Array.isArray(history.value)) continue;
    for (const item of history.value) {
      if (!item?.file) continue;
      recordCandidate({
        key: typeof item.file.key === 'string' && item.file.key ? item.file.key : undefined,
        url: typeof item.file.url === 'string' ? item.file.url : undefined,
        name: typeof item.file.name === 'string' ? item.file.name : undefined,
        type: item.file.type,
        strict: false
      });
    }
  }

  // 3. 递归扫描 variables 与 checkpoint 中的聊天文件引用（仅识别真实 chat S3 key 或文件对象，不误判普通业务字段）
  const walkUnknown = (node: unknown, strict: boolean, depth: number, visited: WeakSet<object>) => {
    if (depth > MAX_MANIFEST_WALK_DEPTH || node === null || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walkUnknown(item, strict, depth + 1, visited);
      }
      return;
    }

    if (!isPlainObjectRecord(node)) return;

    const rawKey = typeof node.key === 'string' && node.key ? node.key : undefined;
    const rawUrl = typeof node.url === 'string' && node.url ? node.url : undefined;
    const rawName = typeof node.name === 'string' && node.name ? node.name : undefined;
    const rawFilename =
      typeof node.filename === 'string' && node.filename ? node.filename : undefined;
    // 保留对 unknown / 旧版 file 的对象形态识别，避免未决外链或无 name 文件变量从授权清单漏出；
    // 真正写入 manifestItem.fileType 时由 recordCandidate 按 isChatFileResolvedType 过滤。
    const hasChatFileType = typeof node.type === 'string' && VALID_CHAT_FILE_TYPES.has(node.type);

    const looksLikeChatFileKey =
      rawKey !== undefined && (parseChatFileS3Key(rawKey) !== null || hasChatFileType);
    const looksLikeExternalFile =
      rawKey === undefined &&
      rawUrl !== undefined &&
      isAbsoluteHttpUrl(rawUrl) &&
      (hasChatFileType || rawName !== undefined);

    if (looksLikeChatFileKey) {
      recordCandidate({
        key: rawKey,
        name: rawName,
        filename: rawFilename,
        type: node.type,
        strict
      });
    } else if (looksLikeExternalFile) {
      recordCandidate({
        url: rawUrl,
        name: rawName,
        filename: rawFilename,
        type: node.type,
        strict: false
      });
    }

    for (const val of Object.values(node)) {
      walkUnknown(val, strict, depth + 1, visited);
    }
  };

  if (variables) {
    walkUnknown(variables, true, 0, new WeakSet());
  }
  if (interruptAnswers) {
    walkUnknown(interruptAnswers, true, 0, new WeakSet());
  }
  if (checkpoint) {
    walkUnknown(checkpoint, false, 0, new WeakSet());
  }

  return Array.from(byIdentity.values());
};

/**
 * 递归剥离跨进程输入载荷中携带私有 S3 `key` 文件对象的临时预签名 `url`（返回非破坏性克隆）。
 *
 * 严格按真实聊天 S3 对象键（`parseChatFileS3Key`）或已授权私有对象键白名单识别，
 * 避免误伤含 `{ key, url }` 字段的普通业务变量对象。
 */
export const stripPrivateFileUrlsForTransport = <T>(
  value: T,
  authorizedObjectKeys?: ReadonlySet<string>
): T => {
  const walk = (node: unknown, depth: number, visited: WeakSet<object>): unknown => {
    if (depth > MAX_MANIFEST_WALK_DEPTH || node === null || typeof node !== 'object') {
      return node;
    }
    if (node instanceof Date || Buffer.isBuffer(node)) {
      return node;
    }
    if (visited.has(node)) {
      return node;
    }
    visited.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => walk(item, depth + 1, visited));
    }

    const record = node as Record<string, unknown>;
    const key = typeof record.key === 'string' ? record.key.trim() : '';
    const hasPrivateFileUrl =
      key.length > 0 &&
      typeof record.url === 'string' &&
      record.url.length > 0 &&
      (parseChatFileS3Key(key) !== null || Boolean(authorizedObjectKeys?.has(key)));

    const cloned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      if (hasPrivateFileUrl && k === 'url') {
        cloned[k] = '';
      } else {
        cloned[k] = walk(v, depth + 1, visited);
      }
    }
    return cloned;
  };

  return walk(value, 0, new WeakSet()) as T;
};
