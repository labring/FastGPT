---
name: oceanbase-adapt
description: 仅在用户显式调用 `$oceanbase-adapt` 或 OceanBase 适配流水线主动触发时使用，按缺口清单将已合入的 MongoDB 增量变更适配到 OceanBase。
---

# OceanBase 新功能增量适配流水线

本 Skill 仅编排**增量适配闭环**；所有表结构、SQL、原语查重、TTL、SeekDB `EXPLAIN`、对抗用例与 QA 口径红线以 [OceanBase 统一规范](../../../code/oceanbase.md)（SSOT）为准，不在此重复。

## Stage 0：缺口发现与合批领单

1. 拉取最新 `upstream/main`（含最新 `packages/dal/db/oceanbase/base.ts`）并核对 `pro` 指针，禁止在旧基线上适配。
2. 流水线或人工运行 `pnpm --silent db:ob:inspect -- --gaps`（或 `--json`）定位缺口（自动化流水线可在 `hasGaps: true` 时主动触发本 Skill 并传入目标域），并结合带 `needs-oceanbase-adapt` 标签的已合入 PR 确认来源范围。
3. **按业务域或强耦合事务合批**：同域多个已合入 PR 合并适配，跨无关域拆独立 PR；确认所有来源普通 PR 均已合入目标基线后新建工作分支。

## Stage 1：差异拆解与方案核对

1. 通读来源 PR 完整 diff（含 `repo.type.ts`、`mongo/*`、Service/API 过渡降级、`pro/` 与测试），列出变更映射（表/列/索引/TTL/方法/清债点）。
2. **跨表视图排查**：`rg` 目标物理表名，确认主仓/Pro 5 个跨表 CQRS 只读视图（`adminTeamSelector`、`datasetTrainingError`、`evaluationRecovery`、`adminTeamSearch`、`adminUserSearch`）及 `pro/.../_shared/*` 是否受影响。
3. **DDL 策略判定**：按 [oceanbase.md §0.3](../../../code/oceanbase.md#0-mongodb-改动范围与双引擎契约)——新表追加递增 `YYYYMMDD_NNNN_<slug>` 建表迁移；已有表 GA 前原地同步 `table.ts` 与初始建表迁移，GA 后（`FROZEN_PUBLISHED_OCEANBASE_MIGRATION_CHECKSUMS` 非空）严格追加 Expand-Contract `ALTER` 迁移并同步终态 `table.ts`。
4. 按 [oceanbase.md §2–§4](../../../code/oceanbase.md) 完成 `base.ts` 原语查重、表结构/索引/TTL 方案确认。

## Stage 2：OceanBase 实现（严禁改 MongoDB）

1. 在目标域落 `oceanbase/table.ts` + `oceanbase/repo.ts`（CQRS 视图仅 `repo.ts`），新表同步挂载 `repo.ts` Token、`repos/registry.ts`、`oceanbase/migrations/registry.ts` 及（如有 TTL）`oceanbase/ttl/registry.ts`。
2. **红线（§0.1）**：严禁修改任何 MongoDB 集合、Schema、字段、索引或 Mongo 仓储实现；遇双库契约冲突无法在 OB 侧化解时立即停下转 `needs_human`，确需改 Mongo 的部分拆回普通 PR。

## Stage 3：契约收紧与过渡代码清债

1. 收紧 `repo.type.ts`：将来源 PR 留下的临时 `?:` 恢复必选，删除 `@ob-pending` 注释，删除已退役的过渡回退方法与 `oceanbase/repo.ts` 残留死方法。
2. 清理上层 Service/API 过渡期方言能力探测（如 `supportsDialect` / `typeof repo.fn === 'function'`）与临时 `{ dialect: 'mongo' }` / `*_TX_REPOS`（须确认同事务全部仓储均已适配）。
3. **跨仓无死锁顺序（§1.3）**：契约在主仓且调用方/视图在 Pro 时，先合 Pro 兼容准备 PR（补视图/Mock，保留 `if (repo.fn)` 判空）→ 再合主仓 OB 适配 PR（改必选、清主仓降级、同步 Pro 指针）→ 后续再清 Pro 冗余判空。

## Stage 4：双引擎对拍与实库硬验

1. 将来源 PR 中 `skipIf` 跳过 OB 的用例及历史 `*.mongo.test.ts` 融合解锁进双引擎 `repo.contract.test.ts`。
2. 配置真实 `FASTGPT_TEST_OCEANBASE_URI` + `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 跑通：目标域双库契约测试 + SeekDB `EXPLAIN` 四门槛（§5.1）+ [对抗用例库](../pr-review/references/oceanbase-verify-cases.md) 适用项 + `schema-drift-guard`（涉 Pro 加 `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1`）+ `oceanbase-ttl-policies` + `package-exports`。
3. 跑通 `pnpm lint:diff`、`pnpm --filter @fastgpt/dal typecheck`、受影响应用 `typecheck`、`pnpm typecheck:test --diff`，并用 `git diff --name-status "$MERGE_BASE"..HEAD` 核对零 Mongo 改动；重跑 `pnpm --silent db:ob:inspect -- --gaps` 确认目标域缺口归零。

## Stage 5–6：独立 PR、专项审查与销项

1. 按 `$create-pr` 提独立 OB 适配 PR：关联全部来源 PR（`Refs #xxxx`），在「边界情况」按 [oceanbase.md §5.4](../../../code/oceanbase.md#54-oceanbase-dal-的-pr-验收口径) 写明 **OceanBase QA 验收口径**，验证段如实记录同提交双库与 SeekDB 实测证据。
2. 走 `$pr-review`（OceanBase 专项一审，高风险/新表/DDL/复杂并发按 §5.2 触发隔离实库二审）收敛至 `pass`。
3. 合入（含联动 Pro PR）后关闭关联排期单、移除来源 PR/Issue 的 `needs-oceanbase-adapt` 追踪态并确认 `db:ob:inspect -- --gaps` 对应项已清零。
