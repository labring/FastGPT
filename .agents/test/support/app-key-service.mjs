import assert from 'node:assert/strict';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 服务子进程复用本地 dev 配置；凭证从 stdin 进入，只接受限定团队下的固定操作。
let rawInput = '';
for await (const chunk of process.stdin) rawInput += chunk;
const input = JSON.parse(rawInput);
const env = JSON.parse(await readFile(input.environmentFile, 'utf8'));
Object.assign(process.env, env);
const appConfig = fileURLToPath(new URL('../../../projects/app/tsconfig.json', import.meta.url));
let temporaryConfig;
const sandboxOperation = [
  'cleanup-owned-sandbox-app',
  'verify-sandbox-cleanup',
  'seed-app-key-sandbox-file'
].includes(input.operation);
if (input.operation === 'lifecycle' || sandboxOperation) {
  // 服务子进程复用 app 的实际 SDK 路径；生命周期操作另将 @/ 切换到 Pro。
  const config = JSON.parse(await readFile(appConfig, 'utf8'));
  const paths = Object.fromEntries(
    Object.entries(config.compilerOptions.paths).map(([key, values]) => [
      key,
      values.map((value) => path.resolve(path.dirname(appConfig), value))
    ])
  );
  if (input.operation === 'lifecycle')
    paths['@/*'] = [fileURLToPath(new URL('../../../pro/admin/src/*', import.meta.url))];
  paths['@fastgpt-plugin/sdk-client'] = [
    fileURLToPath(
      new URL(
        '../../../packages/global/node_modules/@fastgpt-plugin/sdk-client/dist/index.js',
        import.meta.url
      )
    )
  ];
  temporaryConfig = path.join(
    path.dirname(input.environmentFile),
    'service-tsconfig-' + process.pid + '.json'
  );
  await writeFile(
    temporaryConfig,
    JSON.stringify({ extends: appConfig, compilerOptions: { paths } }),
    { mode: 0o600 }
  );
}
process.env.TSX_TSCONFIG_PATH = temporaryConfig ?? appConfig;
const req = createRequire(new URL('../../../projects/app/package.json', import.meta.url));
// Pro 间接加载的词典使用动态 JSON import；同时启用真实 ESM loader，沿用应用打包时的解析语义。
const unregisterEsm = temporaryConfig
  ? req('tsx/esm/api').register({ tsconfig: process.env.TSX_TSCONFIG_PATH })
  : undefined;
const tsx = req('tsx/cjs/api');
const load = (file) =>
  tsx.require(
    fileURLToPath(new URL('../../../' + file, import.meta.url)),
    fileURLToPath(import.meta.url)
  );
let mongo, redis, dbRuntime;
try {
  mongo = load('packages/service/common/mongo/index.ts');
  await mongo.connectionMongo.connect(env.MONGODB_URI);
  if (mongo.connectionLogMongo !== mongo.connectionMongo) {
    await mongo.connectionLogMongo.connect(env.MONGODB_LOG_URI ?? env.MONGODB_URI);
  }
  const db = mongo.connectionMongo.connection.db;
  const team = await db
    .collection('teams')
    .findOne({ _id: new mongo.Types.ObjectId(input.teamId) });
  assert.ok(team && /^FG-TEST(?:[- ])/.test(team.name ?? ''), '服务操作仅限本轮测试团队');
  const dalRuntime = load('packages/service/common/db/dalRuntime.ts');
  dbRuntime = load('packages/dal/db/runtime.ts');
  dalRuntime.configureDalRuntime({
    dialect: 'mongo',
    mainWriteUrl: env.MONGODB_URI,
    logWriteUrl: env.MONGODB_LOG_URI
  });
  redis = load('packages/dal/redis/runtime/index.ts');
  await redis.configureRedisRuntime({ redisUrl: env.REDIS_URL });
  if (sandboxOperation) {
    const { systemInstanceConfig } = load(
      'packages/service/common/system/systemInstanceConfig/service.ts'
    );
    await systemInstanceConfig.initialize();
  }
  let result;
  if (input.operation === 'auth-flags') {
    const { parseHeaderCert } = load('packages/service/support/permission/auth/common.ts');
    result = [];
    for (const type of ['app', 'personal'])
      for (const authApiKey of [undefined, false, true])
        for (const authAppApiKey of [undefined, false, true]) {
          let accepted = false,
            actualType;
          try {
            const cert = await parseHeaderCert({
              req: { headers: { authorization: 'Bearer ' + input.keys[type] } },
              ...(authApiKey === undefined ? {} : { authApiKey }),
              ...(authAppApiKey === undefined ? {} : { authAppApiKey })
            });
            accepted = true;
            actualType = cert.apiKeyType;
          } catch (error) {
            assert.ok(
              ['unAuthorization', 'unAuthApiKey'].includes(error?.statusText ?? error),
              '鉴权关闭应返回已知认证拒绝，不能把服务异常当作通过'
            );
          }
          assert.equal(accepted, Boolean(type === 'app' ? authAppApiKey : authApiKey));
          if (accepted) assert.equal(actualType, type);
          result.push({
            type,
            authApiKey: authApiKey ?? 'default',
            authAppApiKey: authAppApiKey ?? 'default',
            accepted
          });
        }
  } else if (input.operation === 'prepare-resources') {
    assert.match(input.name, /^FG-TEST-/);
    const { MongoDataset } = load('packages/service/core/dataset/schema.ts');
    const { MongoAgentSkills } = load('packages/service/core/ai/skill/model/schema.ts');
    const identity = { teamId: input.teamId, tmbId: input.tmbId, name: input.name };
    const dataset = await MongoDataset.create(identity);
    try {
      const skill = await MongoAgentSkills.create({ ...identity, source: 'personal' });
      result = {
        datasetId: String(dataset._id),
        skillId: String(skill._id),
        datasetCollection: MongoDataset.collection.name,
        skillCollection: MongoAgentSkills.collection.name
      };
    } catch (error) {
      await MongoDataset.deleteOne({ _id: dataset._id });
      throw error;
    }
  } else if (input.operation === 'cleanup-owned-sandbox-app') {
    // 共享 dev 队列可能被其他分支消费；只对本轮团队的独立应用执行当前代码的正常清理处理器。
    const { initS3Buckets } = load('packages/service/common/s3/index.ts');
    initS3Buckets();
    const { injectRepo } = load('packages/dal/db/container.ts');
    const { AppRepoToken } = load('packages/dal/db/repos/app/repo.ts');
    const { runInTransaction } = load('packages/dal/db/transaction.ts');
    const { deleteAppsImmediate, deleteAppDataProcessor } = load(
      'packages/service/core/app/controller.ts'
    );
    const apps = injectRepo(AppRepoToken);
    const { appId, teamId } = input;
    const app = await runInTransaction(async (tx) => {
      const current = await apps.findById({ id: appId, tx });
      if (!current) return;
      assert.equal(current.teamId, teamId, '应用必须属于本轮测试团队');
      assert.match(current.name, /^FG-TEST-/);
      await deleteAppsImmediate({ teamId, appIds: [appId], tx });
      await apps.markDeleted({
        teamId,
        appIds: [appId],
        deleteTime: current.deleteTime ?? new Date(),
        tx
      });
      return current;
    });
    if (app) await deleteAppDataProcessor({ app, teamId });
    assert.equal(await apps.findById({ id: appId }), null, '测试应用应已物理删除');
    result = { appId, removed: true, executor: 'current-service-processor' };
  } else if (input.operation === 'verify-sandbox-cleanup') {
    // 应用删除已执行正常资源回收；此处只读验证，避免重入已物理删除的 source。
    const { injectRepo } = load('packages/dal/db/container.ts');
    const { SandboxInstanceRepoToken } = load('packages/dal/db/repos/sandboxInstance/repo.ts');
    const instances = await injectRepo(SandboxInstanceRepoToken).findManyBySource({
      sourceType: 'app',
      sourceId: input.appId
    });
    assert.equal(instances.length, 0, '沙盒实例记录应已清空');
    const { createOpenSandboxResourceClient, disconnectSandbox } = load(
      'packages/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox.ts'
    );
    for (const resource of input.resources) {
      assert.equal(resource.sourceId, input.appId);
      assert.equal(resource.provider, 'opensandbox');
      const client = createOpenSandboxResourceClient({ sandboxId: resource.sandboxId });
      try {
        assert.equal(await client.getInfo(), null, '远端 Sandbox 应已删除');
      } finally {
        await disconnectSandbox(client);
      }
    }
    result = {
      appId: input.appId,
      remaining: instances.length,
      remoteResourcesChecked: input.resources.length
    };
  } else if (input.operation === 'seed-app-key-sandbox-file') {
    // 单应用 Key 对沙盒仅只读且与个人 Key 主体隔离；夹具经当前服务路径写入 app-apikey: 隔离沙盒。
    const { Readable } = await import('node:stream');
    load('packages/service/common/s3/index.ts').initS3Buckets();
    const { injectRepo } = load('packages/dal/db/container.ts');
    const { AppRepoToken } = load('packages/dal/db/repos/app/repo.ts');
    const { resolveAppApiKeySandboxUserId } = load('packages/service/core/ai/sandbox/utils/id.ts');
    const { prepareSandboxFileParentDirectories } = load(
      'packages/service/core/ai/sandbox/application/file.ts'
    );
    const { getSandboxClient } = load(
      'packages/service/core/ai/sandbox/application/runtime/client.ts'
    );
    const { buildSandboxClientQueryFromChatSource } = load(
      'packages/service/core/ai/sandbox/interface/runtime.ts'
    );
    const app = await injectRepo(AppRepoToken).findById({ id: input.appId });
    assert.ok(app && app.teamId === input.teamId && /^FG-TEST-/.test(app.name ?? ''));
    const userId = resolveAppApiKeySandboxUserId({
      appId: input.appId,
      customUid: input.customUid
    });
    const sandbox = await getSandboxClient(
      buildSandboxClientQueryFromChatSource({
        sourceType: 'app',
        sourceId: input.appId,
        userId,
        chatId: input.chatId
      })
    );
    try {
      const providerPath = sandbox.resolveRuntimePath(input.path, { allowAbsolutePath: false });
      await prepareSandboxFileParentDirectories(sandbox.opensandbox, [providerPath]);
      const data = Readable.toWeb(Readable.from([Buffer.from(input.contentBase64, 'base64')]));
      const [writeResult] = await sandbox.opensandbox.writeFiles([{ path: providerPath, data }]);
      assert.ok(writeResult && !writeResult.error, writeResult?.error?.message ?? 'write failed');
      result = { userId, path: input.path, bytesWritten: writeResult.bytesWritten };
    } finally {
      await sandbox.close().catch(() => {});
    }
  } else if (input.operation === 'lifecycle') {
    const { runLifecycleOperation } = await import('./app-key-lifecycle-service.mjs');
    result = await runLifecycleOperation({ input, load, mongo, db });
  } else throw Error('Unsupported operation');
  process.stdout.write('\nFG_TEST_RESULT=' + JSON.stringify(result) + '\n');
  process.exitCode = 0;
} catch (error) {
  process.stdout.write(
    '\nFG_TEST_ERROR=' + JSON.stringify({ name: error.name, message: error.message }) + '\n'
  );
  process.exitCode = 1;
} finally {
  await dbRuntime?.closeDbRuntime().catch(() => {});
  await redis?.closeRedisRuntime?.().catch(() => {});
  await mongo?.connectionMongo.disconnect();
  if (mongo?.connectionLogMongo && mongo.connectionLogMongo !== mongo.connectionMongo) {
    await mongo.connectionLogMongo.disconnect();
  }
  await unregisterEsm?.();
  if (temporaryConfig) await rm(temporaryConfig, { force: true });
  // DAL 客户端由本子进程拥有，不让全局 logger/定时器阻止进程结束。
  process.exit(process.exitCode ?? 1);
}
