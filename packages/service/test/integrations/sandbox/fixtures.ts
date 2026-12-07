import {
  SANDBOX_ARCHIVE_PREFIX,
  type S3SandboxSource
} from '@fastgpt/service/common/s3/sources/sandbox';
import { deleteSandboxResource } from '@fastgpt/service/core/ai/sandbox/application/resource';
import type { SandboxClientQuery } from '@fastgpt/service/core/ai/sandbox/application/runtime/type';
import {
  findSandboxInstanceBySandboxId,
  getSandboxInstanceCollection
} from '@test/utils/sandboxInstanceFixture';
import { MongoApp } from '@fastgpt/service/core/app/schema';

/** 集成测试单用例 App Sandbox 清理：先解除进行中的 `operation.retryAfter` 冷却，再清理远端容器/卷、Mongo 记录、S3 归档与测试 App。 */
export const cleanupAppSandbox = async (
  query: SandboxClientQuery,
  s3Sandbox: S3SandboxSource
): Promise<void> => {
  const doc = await findSandboxInstanceBySandboxId(query.sandboxId);
  if (doc) {
    if (doc.operation) {
      await getSandboxInstanceCollection().updateOne(
        { sandboxId: doc.sandboxId, 'operation.id': doc.operation.id },
        { $set: { 'operation.retryAfter': new Date(0) } }
      );
    }
    if (doc.provider === 'opensandbox') {
      await deleteSandboxResource({
        ...doc,
        provider: 'opensandbox'
      }).catch(() => undefined);
    }
    await getSandboxInstanceCollection()
      .deleteOne({ sandboxId: doc.sandboxId })
      .catch(() => undefined);
  }
  await s3Sandbox.client
    .deleteObjectsByPrefix({
      prefix: `${SANDBOX_ARCHIVE_PREFIX}/${encodeURIComponent(query.sandboxId)}/`
    })
    .catch(() => undefined);
  await MongoApp.deleteOne({ _id: query.sourceId }).catch(() => undefined);
};
