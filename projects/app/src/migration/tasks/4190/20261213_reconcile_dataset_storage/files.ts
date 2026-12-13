import { createHash } from 'node:crypto';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { getS3ParsedPrefix, isOpaqueS3ParsedObjectKey } from '@fastgpt/service/common/s3/opaqueKey';
import { parseChatFileS3Key } from '@fastgpt/service/common/s3/sources/chat/key';
import { parseDatasetFileS3Key } from '@fastgpt/service/common/s3/sources/dataset/key';
import { getStorageKeyCandidates } from '@fastgpt/service/common/s3/utils/assert';
import { getS3ObjectKeysFromTexts } from '@fastgpt/service/common/s3/utils/preview';
import {
  getChunkImageReferences,
  parseChunkImageKey
} from '@fastgpt/service/core/dataset/data/inlineImages/utils';
import type { SystemMigrationContext } from '@/migration/registry';

type InspectionContext = Pick<SystemMigrationContext, 'signal' | 'assertActive' | 'reportProgress'>;

const primary = { readPreference: 'primary' } as const;
const collection = (name: string) => connectionMongo.connection.collection(name);
const datasetPattern = /^[0-9a-f]{24}$/;
type Owner = { teamId: Types.ObjectId; datasetId: Types.ObjectId };
type PageCache = { scope: string; keys: Set<string> };
type FileRefs = {
  q?: string;
  a?: string;
  imageId?: string;
  history?: { q?: string; a?: string }[];
  indexes?: { text?: string }[];
  draftIndexes?: { text?: string }[];
};

/** 独立图、正文、历史版本和待训练索引都可能持有同一个对象。复用预览解析及受管图片的转义规则。 */
function readChunkKeys(doc: FileRefs) {
  // 使用原生集合读取，不能依赖历史数组及每个子项都满足当前写入契约。
  const history = Array.isArray(doc.history) ? doc.history : [];
  const indexes = [doc.indexes, doc.draftIndexes].flatMap((items) =>
    Array.isArray(items) ? items.map((item) => item?.text) : []
  );
  const texts = [doc.q, doc.a, ...history.flatMap((item) => [item?.q, item?.a]), ...indexes].filter(
    (text): text is string => typeof text === 'string' && text.includes('dataset')
  );
  return [
    doc.imageId,
    ...indexes,
    ...getS3ObjectKeysFromTexts(texts),
    ...getChunkImageReferences(texts.map((q) => ({ q })))
  ];
}

/**
 * 按团队和库走复合索引，逐批读取可能含图的分块。仅缓存页尾库的有限引用，跨页复用；
 * 超过上限时仍精确检查本页，下一页重新查库，不把截断的引用集用于判定。
 */
async function findDatasetRefs({
  context,
  owners,
  targets,
  cache
}: {
  context: InspectionContext;
  owners: Owner[];
  targets: Set<string>;
  cache: PageCache;
}) {
  const live = new Set<string>();
  const scopeKey = ({ teamId, datasetId }: Owner) => `${teamId}/${datasetId}`;
  const scan = owners.filter((owner) => scopeKey(owner) !== cache.scope);
  if (scan.length < owners.length) {
    for (const key of targets) if (cache.keys.has(key)) live.add(key);
  }
  if (!scan.length) return live;

  const last = owners[owners.length - 1];
  const lastPrefix = `dataset/${last.datasetId}/`;
  const next = new Set<string>();
  let remaining = 4 * 1024 * 1024;
  function record(key: string) {
    if (targets.has(key)) live.add(key);
    if (remaining >= 0 && key.startsWith(lastPrefix) && !next.has(key)) {
      remaining -= key.length + 64;
      if (remaining >= 0) next.add(key);
    }
  }
  function reference(datasetId: Types.ObjectId, value: unknown, source = false) {
    if (typeof value !== 'string' || !value.startsWith(`dataset/${datasetId}/`)) return;
    let keys = [value];
    try {
      keys = getStorageKeyCandidates(value);
    } catch {
      // 旧 key 可能不符合当前上传校验，仍按原值保护。
    }
    for (const key of keys) {
      record(key);
      if (source) record(getS3ParsedPrefix(key));
    }
  }

  // 同一团队合并为一个索引范围，避免一页内每个库都产生一条查询分支。
  const teams = new Map<string, { teamId: Types.ObjectId; datasetIds: Types.ObjectId[] }>();
  for (const { teamId, datasetId } of scan) {
    const group = teams.get(String(teamId));
    if (group) group.datasetIds.push(datasetId);
    else teams.set(String(teamId), { teamId, datasetIds: [datasetId] });
  }
  const scopes = [...teams.values()].map(({ teamId, datasetIds }) => ({
    teamId,
    datasetId: { $in: datasetIds }
  }));
  const sources = collection('dataset_collections').find(
    { $or: scopes, fileId: /^dataset\// },
    { ...primary, projection: { datasetId: 1, fileId: 1 } }
  );
  for await (const row of sources) {
    context.signal.throwIfAborted();
    reference(row.datasetId, row.fileId, true);
  }
  const fields = [
    'q',
    'a',
    'imageId',
    'indexes.text',
    'draftIndexes.text',
    'history.q',
    'history.a'
  ];
  for (const name of ['dataset_datas', 'dataset_qa_trainings']) {
    const paths = name === 'dataset_datas' ? fields : ['q'];
    const cursor = collection(name).find(
      { $and: [{ $or: scopes }, { $or: paths.map((path) => ({ [path]: /dataset/ })) }] },
      {
        ...primary,
        projection: { datasetId: 1, ...Object.fromEntries(paths.map((path) => [path, 1])) },
        batchSize: 100
      }
    );
    for await (const row of cursor) {
      context.signal.throwIfAborted();
      for (const key of readChunkKeys(row as FileRefs)) reference(row.datasetId, key);
    }
  }
  cache.scope = remaining >= 0 ? scopeKey(last) : '';
  cache.keys = remaining >= 0 ? next : new Set();
  return live;
}

type Candidate =
  | { key: string; kind: 'missingDataset' | 'missingSource' | 'missingImage'; datasetId: string }
  | {
      key: string;
      kind: 'missingChat';
      chatId: string;
      sourceId: string;
      sourceType: ChatSourceTypeEnum;
    };

async function datasetCandidates(context: InspectionContext, keys: string[], cache: PageCache) {
  const files = keys.flatMap((key) => {
    const file = parseDatasetFileS3Key(key);
    if (!file || !datasetPattern.test(file.datasetId) || key.endsWith('/')) return [];
    return [{ key, ...file }];
  });
  if (!files.length) return { count: 0, candidates: [] };
  const ids = [...new Set(files.map(({ datasetId }) => datasetId))];
  const datasets = await collection('datasets')
    .find(
      { _id: { $in: ids.map((id) => new Types.ObjectId(id)) } },
      { ...primary, projection: { teamId: 1 } }
    )
    .toArray();
  const existing = new Map(datasets.map((row) => [String(row._id), row]));
  const owners = new Map<string, Owner>();
  const targets = new Set<string>();
  const candidates: Candidate[] = [];
  const checks: { key: string; datasetId: string; parsed?: string; image: boolean }[] = [];
  for (const { key, datasetId, filename } of files) {
    const dataset = existing.get(datasetId);
    if (!dataset) {
      candidates.push({ key, kind: 'missingDataset', datasetId });
      continue;
    }
    if (!dataset.teamId) continue;
    const parsed =
      isOpaqueS3ParsedObjectKey(key) || /^[^/]+-parsed\/[^/]+$/.test(filename)
        ? key.slice(0, key.lastIndexOf('/'))
        : undefined;
    const image = !!parsed || !!parseChunkImageKey(key);
    // 源文件含历史 basename 和新 file/ 布局。未知子目录没有足够证据认定为无引用。
    if (!image && !/^(?:file\/)?[^/]+$/.test(filename)) continue;
    owners.set(datasetId, { teamId: dataset.teamId, datasetId: dataset._id });
    targets.add(key);
    if (parsed) targets.add(parsed);
    checks.push({ key, datasetId, parsed, image });
  }
  const count = candidates.length + checks.length;
  const live = await findDatasetRefs({ context, owners: [...owners.values()], targets, cache });
  for (const { key, datasetId, parsed, image } of checks) {
    if (!live.has(key) && !(parsed && live.has(parsed))) {
      candidates.push({ key, datasetId, kind: image ? 'missingImage' : 'missingSource' });
    }
  }
  return { count, candidates };
}

/** 会话按来源、资源 ID 和 chatId 定位。忽略 UID 和消息明细，兼容未存 sourceType 的旧应用会话。 */
async function chatCandidates(keys: string[]) {
  const files = keys.flatMap((key) => {
    const file = parseChatFileS3Key(key);
    if (!file || !/^[a-f0-9]{24}$/i.test(file.sourceId) || key.endsWith('/')) return [];
    const rawId = key.split('/')[file.legacyAppKey ? 3 : 4];
    return [
      {
        key,
        sourceId: file.sourceId.toLowerCase(),
        sourceType: file.sourceType,
        chatId: file.chatId,
        rawId
      }
    ];
  });
  if (!files.length) return { count: 0, candidates: [] };
  const chatIds = [...new Set(files.flatMap(({ chatId, rawId }) => [chatId, rawId]))];
  const appIds = [...new Set(files.map(({ sourceId }) => sourceId))].map(
    (id) => new Types.ObjectId(id)
  );
  const scope = (type: string, id: string, chatId: string) => JSON.stringify([type, id, chatId]);
  const wanted = new Set(
    files.flatMap(({ sourceType, sourceId, chatId, rawId }) => [
      scope(sourceType, sourceId, chatId),
      scope(sourceType, sourceId, rawId)
    ])
  );
  const chats = collection('chats').find(
    { chatId: { $in: chatIds }, appId: { $in: appIds } },
    { ...primary, projection: { appId: 1, sourceType: 1, chatId: 1 } }
  );
  for await (const chat of chats) {
    wanted.delete(
      scope(chat.sourceType ?? ChatSourceTypeEnum.app, String(chat.appId), chat.chatId)
    );
  }
  const candidates: Candidate[] = [];
  for (const { key, sourceType, sourceId, chatId, rawId } of files) {
    if (
      wanted.has(scope(sourceType, sourceId, chatId)) &&
      wanted.has(scope(sourceType, sourceId, rawId))
    ) {
      candidates.push({ key, kind: 'missingChat', sourceType, sourceId, chatId });
    }
  }
  return { count: files.length, candidates };
}

/** 上传未转正、待清理的对象不重复报告。以桶和完整路径匹配，目录必须含尾斜杠。 */
async function excludePending(bucketName: string, candidates: Candidate[]) {
  if (!candidates.length) return [];
  const keys = candidates.map(({ key }) => key);
  const targets = new Set(keys);
  // 业务删除目录最深到 chat/<来源>/<资源>/<用户>/<会话>/。不展开后续任意嵌套的文件名。
  function prefixesOf(key: string) {
    const dirs: string[] = [];
    let end = key.indexOf('/');
    for (let depth = 2; depth <= 5; depth++) {
      end = key.indexOf('/', end + 1);
      if (end < 0) break;
      dirs.push(key.slice(0, end + 1));
    }
    return dirs;
  }
  const prefixes = new Set(keys.flatMap(prefixesOf));
  const tasks = collection('s3_ttls').find(
    {
      bucketName,
      $or: [
        { minioKey: { $in: keys } },
        // 三类任务互斥，批量与目录任务只查复合索引里 minioKey 缺失的范围。
        { minioKey: null, keys: { $in: keys } },
        { minioKey: null, prefixKey: { $in: [...prefixes] } }
      ]
    },
    { ...primary, projection: { minioKey: 1, keys: 1, prefixKey: 1 } }
  );
  const pending = new Set<string>();
  for await (const task of tasks) {
    if (task.minioKey) pending.add(task.minioKey);
    if (task.prefixKey) pending.add(task.prefixKey);
    if (Array.isArray(task.keys)) {
      for (const key of task.keys) if (targets.has(key)) pending.add(key);
    }
  }
  return candidates.filter(
    ({ key }) => !pending.has(key) && !prefixesOf(key).some((dir) => pending.has(dir))
  );
}

/** 文件核查只读。S3 续页令牌可能是原始文件名，中断后仅此阶段从头读取。 */
export async function inspectFiles(context: InspectionContext) {
  const stats = {
    files: 0,
    candidates: 0,
    missingDataset: 0,
    missingSource: 0,
    missingImage: 0,
    missingChat: 0
  };
  const examples = new Set<string>();
  const chatExamples = new Set<string>();
  const cache: PageCache = { scope: '', keys: new Set() };
  async function inspect(bucketName: string, prefix: 'dataset/' | 'chat/') {
    await context.assertActive();
    const bucket = global.s3BucketMap?.[bucketName];
    if (!bucket) throw new Error('Storage unavailable');
    await bucket.client.listObjects({
      prefix,
      onPage: async (keys) => {
        await context.assertActive();
        const page =
          prefix === 'dataset/'
            ? await datasetCandidates(context, keys, cache)
            : await chatCandidates(keys);
        for (const candidate of await excludePending(bucketName, page.candidates)) {
          stats.candidates++;
          stats[candidate.kind]++;
          if (candidate.kind === 'missingChat') {
            // chatId 可由外部传入，展示值限长，不记录原始路径、文件名或用户身份。
            const id = /^[\w-]{1,64}$/.test(candidate.chatId)
              ? candidate.chatId
              : '#' + createHash('sha256').update(candidate.chatId).digest('hex').slice(0, 16);
            if (chatExamples.size < 5)
              chatExamples.add(`${candidate.sourceType}/${candidate.sourceId}/${id}`);
          } else if (examples.size < 10) examples.add(candidate.datasetId);
        }
        stats.files += page.count;
        await context.reportProgress({
          key: 'files',
          status: SystemMigrationStatusEnum.running,
          current: stats.files
        });
      }
    });
  }
  await inspect(S3Buckets.private, 'dataset/');
  for (const bucket of new Set([S3Buckets.private, S3Buckets.public]))
    await inspect(bucket, 'chat/');
  return {
    ...stats,
    examples: [...examples].join(', ') || '-',
    chatExamples: [...chatExamples].join(', ') || '-'
  };
}
