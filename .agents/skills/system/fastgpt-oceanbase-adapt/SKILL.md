---
name: fastgpt-oceanbase-adapt
description: 仅在用户显式调用 `$fastgpt-oceanbase-adapt` 或 OceanBase 适配流水线主动触发时使用，按缺口清单将已合入的 MongoDB 增量变更适配到 OceanBase。
---

# OceanBase 新功能增量适配流水线

按缺口清单确定范围，完成实现、双库验证和销项。表结构、SQL、TTL、执行计划与验收标准见 [OceanBase 规范](../../../code/oceanbase.md)。

请求只盘点缺口时，在指定版本按下方协议读取或生成扫描结果，列明已检查的范围、缺口和未验证项后停止。不得创建工作分支、实施适配、提交 PR 或销项。缺口本身不授权后续操作。

## Stage 0：缺口发现与合批领单

1. 拉取最新 `upstream/main`（含最新 `packages/dal/db/oceanbase/base.ts`）并核对 `pro` 指针，禁止在旧基线上适配。
2. 运行 `pnpm --silent db:ob:inspect -- --gaps --scope all --json`。流水线可在 `hasGaps: true` 时触发本 Skill 并传入目标域。结合已合入 PR 的「OceanBase 适配待办」与实际差异确认来源，`needs-oceanbase-adapt` 只辅助检索。
3. **按业务域或强耦合事务合批**：同域多个已合入 PR 合并适配，跨无关域拆独立 PR；确认所有来源普通 PR 均已合入目标基线后新建工作分支。

### 扫描结果与销项协议

- 退出码 0 表示命令执行成功。`hasGaps` 表示检出的缺口，不能代替完整性检查。比对 `requestedScopes`、实际 `scopes[].scope` 和带原因的 `skippedScopes`。缺 Pro 时默认扫描保留主仓结果，显式只查 Pro 仍报错。
- `complete` 仅表示请求范围均已扫描且没有已知解析缺口，不能证明双库行为一致。任一范围缺失、`scopes[].unresolved` 非空或旧输出缺少完整性字段时，只盘点已知项，禁止自动销项或据此删除方法。外部契约、动态索引等无法静态确认时按原因复核。
- 按 `scopes[].gapIds` 去重，格式为 `scope:domain:type:member`，各段按 `encodeURIComponent` 编码。记录来源 PR、主仓 SHA 与 Pro 指针作为证据。行号不参与身份。旧无键注释按文件与说明识别，改写时人工关联旧项。
- 销项须同时满足配套 PR 全部合入、合入内容与双库验证通过的版本一致、在目标主干及其锁定 Pro 上完整复扫且目标 ID 消失。核对来源差异，防止改名、删注释或移除测试造成假销项。其他域仍有待办不阻塞本项。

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
3. 跨仓配套按 [OceanBase §1.3](../../../code/oceanbase.md) 准备兼容提交和联动验证。

## Stage 4：双引擎对拍与实库硬验

1. 将来源 PR 中 `skipIf` 跳过 OB 的用例及历史 `*.mongo.test.ts` 融合解锁进双引擎 `repo.contract.test.ts`。
2. 配置真实 `FASTGPT_TEST_OCEANBASE_URI` + `FASTGPT_TEST_REQUIRED_OCEANBASE=1` 跑通：目标域双库契约测试 + SeekDB `EXPLAIN` 四门槛（§5.1）+ [对抗用例库](../fastgpt-pr-review/references/oceanbase-verify-cases.md) 适用项 + `schema-drift-guard`（涉 Pro 加 `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1`）+ `oceanbase-ttl-policies` + `package-exports`。
3. 跑通 `pnpm lint:diff`、`pnpm --filter @fastgpt/dal typecheck`、受影响应用 `typecheck`、`pnpm typecheck:test --diff`，并用 `git diff --name-status "$MERGE_BASE"..HEAD` 核对零 Mongo 改动；重跑 `pnpm --silent db:ob:inspect -- --gaps` 确认目标域缺口归零。

## Stage 5–6：独立 PR、专项审查与销项

只要求实现时交付已验证的本地差异。以下步骤分别按本次委托或可信流水线明确授予的权限执行。

1. 按 `$fastgpt-pr-submit` 提独立 OB 适配 PR：关联全部来源 PR（`Refs #xxxx`），在「边界情况」按 [oceanbase.md §5.4](../../../code/oceanbase.md#54-oceanbase-dal-的-pr-验收口径) 写明 **OceanBase QA 验收口径**，验证段如实记录同提交双库与 SeekDB 实测证据。
2. 用户或可信流水线显式调用时，执行 `$fastgpt-pr-review`（OceanBase 专项一审，高风险/新表/DDL/复杂并发按 §5.2 触发隔离实库二审）收敛至 `pass`。
   未触发审查时报告待审状态，不推断为通过。
3. 获得销项授权后按上方「扫描结果与销项协议」逐项确认，再关闭对应排期单。来源 PR 或 Issue 的全部待办均已完成时才移除其追踪标签。
