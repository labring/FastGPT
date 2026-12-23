import type { Kysely } from 'kysely';
import z from 'zod';
import { OceanBaseRepositoryBase } from '@fastgpt/dal/db/oceanbase/base';
import type { DbSession } from '@fastgpt/dal/db/types';

type TypecheckOceanBaseDatabase = {
  ob_typecheck_items: {
    _id: string;
    code: string;
    status: string;
  };
};

export const TypecheckReadSchema = z.object({
  _id: z.string(),
  code: z.string(),
  status: z.string()
});

/**
 * CI 实际编译的编译期契约反例锁（由 `packages/dal/tsconfig.typecheck-tests.json` 接入 `pnpm --filter @fastgpt/dal typecheck`）：
 * `upsertRow` 仅接受单一 `tx` 会话来源，必须通过 `this.db(tx)` 统一校验方言/数据源与事务连接，
 * 禁止传入外部 `executor`（无论是否同时携带 `tx`）。若任一方法重新引入 `executor` 参数，对应 `@ts-expect-error` 将触发
 * `TS2578` 并阻断 CI。
 */
export class TypecheckGuardOceanBaseRepo extends OceanBaseRepositoryBase<
  TypecheckOceanBaseDatabase,
  'ob_typecheck_items',
  typeof TypecheckReadSchema
> {
  verifySingleExecutorInvariants(
    executor: Kysely<TypecheckOceanBaseDatabase>,
    tx?: DbSession
  ): void {
    // 合法路径：只允许通过 tx（或省略）由基类统一解析写执行器
    void this.upsertRow({
      tx,
      values: { _id: '670000000000000000000001', code: 'a', status: 'pending' },
      update: { status: 'done' }
    });

    // 双来源（tx + executor）必须编译失败，避免 executor 绕过会话校验
    void this.upsertRow({
      // @ts-expect-error upsertRow rejects simultaneous executor and tx
      executor,
      tx,
      values: { _id: '670000000000000000000001', code: 'a', status: 'pending' },
      update: { status: 'done' }
    });

    // 仅传 executor 同样必须编译失败
    void this.upsertRow({
      // @ts-expect-error upsertRow rejects executor-only input
      executor,
      values: { _id: '670000000000000000000001', code: 'a', status: 'pending' },
      update: { status: 'done' }
    });
  }
}
