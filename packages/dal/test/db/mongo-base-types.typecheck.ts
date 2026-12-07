import type { Types } from 'mongoose';
import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '@fastgpt/dal/db/mongo/base';
import { PersistedDateSchema } from '@fastgpt/dal/db/parse';
import type { DbReadOptions, DbSession } from '@fastgpt/dal/db/types';

type TypecheckDoc = {
  _id: Types.ObjectId;
  code: string;
  createTime: Date;
};

export const TypecheckReadSchema = z.object({
  _id: EntityIdSchema,
  code: z.string(),
  createTime: PersistedDateSchema
});

const TypecheckCursorSchema = z.object({ _id: EntityIdSchema }).transform((doc) => doc._id);

/**
 * CI 实际编译的编译期契约反例锁（由 `packages/dal/tsconfig.typecheck-tests.json` 接入 `pnpm --filter @fastgpt/dal typecheck`）：
 * 若任何重载收紧或判别联合约束发生回退，对应 `@ts-expect-error` 将触发 `TS2578` 并阻断 CI。
 */
export class TypecheckGuardRepo extends MongoRepositoryBase<
  TypecheckDoc,
  typeof TypecheckReadSchema
> {
  verifyCompileTimeInvariants(tx?: DbSession): void {
    const readOpts = this.readOpts({ tx });
    const txOpts = this.txOpts(tx);

    // 1. 显式指定自定义 Schema 泛型但省略 readSchema 时，全部读写/解析原语均须编译报错
    // @ts-expect-error findOffsetPage rejects explicit TSchema without matching readSchema
    void this.findOffsetPage<z.ZodNumber>({
      filter: {},
      projection: { _id: 1, code: 1, createTime: 1 },
      sort: { _id: 1 },
      defaultLimit: 10,
      maxLimit: 50,
      readOpts
    });

    // @ts-expect-error findManyByInChunks rejects explicit TSchema without matching readSchema
    void this.findManyByInChunks<string, z.ZodNumber>({
      values: ['a'],
      buildFilter: (codeFilter) => ({ code: codeFilter }),
      readOpts
    });

    // @ts-expect-error findAllByIdCursor rejects explicit TSchema without matching readSchema
    void this.findAllByIdCursor<z.ZodNumber>({
      projection: { _id: 1, code: 1, createTime: 1 },
      defaultBatchSize: 10,
      maxBatchSize: 50,
      readOpts
    });

    // @ts-expect-error findKeysetPage rejects explicit TSchema without matching readSchema
    void this.findKeysetPage<typeof TypecheckCursorSchema, z.ZodNumber>({
      filter: {},
      projection: { _id: 1, code: 1, createTime: 1 },
      sort: { _id: 1 },
      defaultLimit: 10,
      maxLimit: 50,
      cursorSchema: TypecheckCursorSchema,
      readOpts
    });

    // @ts-expect-error insertChunked rejects explicit TSchema without matching readSchema
    void this.insertChunked<Record<string, unknown>, z.ZodNumber>({
      docs: [{ code: 'a', createTime: new Date() }],
      txOpts
    });

    // @ts-expect-error upsertRow rejects explicit TSchema without matching readSchema
    void this.upsertRow<z.ZodNumber>({
      uniqueKey: { code: 'a' },
      set: { createTime: new Date() },
      txOpts
    });

    // @ts-expect-error parseRow rejects explicit TSchema without customSchema
    void this.parseRow<z.ZodNumber>({});

    // @ts-expect-error parseNullable rejects explicit TSchema without customSchema
    void this.parseNullable<z.ZodNumber>({});

    // @ts-expect-error parseList rejects explicit TSchema without customSchema
    void this.parseList<z.ZodNumber>([]);

    // 2. findOffsetPage 不再接受冗余 tx，必须仅通过 readOpts 透传 session
    void this.findOffsetPage({
      filter: {},
      projection: { _id: 1, code: 1, createTime: 1 },
      sort: { _id: 1 },
      defaultLimit: 10,
      maxLimit: 50,
      // @ts-expect-error findOffsetPage derives serial vs parallel solely from readOpts.session
      tx,
      readOpts
    });

    // 3. bulkUpsertChunked 在 retryMode='all' 下禁止传入会被静默忽略的 canRetryOperation
    // @ts-expect-error canRetryOperation is only valid when retryMode is 'collidingOnly'
    void this.bulkUpsertChunked({
      uniqueKeyFields: ['code'],
      retryMode: 'all',
      canRetryOperation: () => true,
      operations: [],
      txOpts
    });

    // 4. DbReadOptions 保持跨库纯净，禁止污染 Mongo 私有 forcePrimary
    const badReadOptions: DbReadOptions = {
      tx,
      useReadReplica: true,
      // @ts-expect-error DbReadOptions must remain cross-dialect pure without forcePrimary
      forcePrimary: true
    };
    void badReadOptions;
  }
}
