# 团队成员离职资源交接：大集合量级 MQ 异步化待办

## 当前实现现状

- `packages/service/support/user/team/transfer.ts`（`transferTeamMemberResources`）与 `pro/admin/src/service/support/user/controller.ts`（`removeUserFromTeam`）当前在同一 MongoDB 事务内完成成员离队与资源/权限交接：
  - **已做批次控制（单事务内每批 500 条）**：`dataset_collections` 所有权转移（`transferMemberCollections`）与集合级 ACL 合并/清理均按 `_id` 升序游标每批 500 条分批执行，控制单次内存与 `bulkWrite` 体积。
  - **未分批部分**：成员组、应用/外链、知识库、技能、API Key 及非集合资源 ACL（`app` / `dataset` / `agentSkill` / `model`）按一次查询更新处理。
  - **全链路超时配置**：事务提交超时（`TEAM_MEMBER_TRANSFER_TRANSACTION_TIMEOUT_MS`）与前端移出/主动离开接口请求超时均已抬升至 **180s**；团队锁 `withTeamLock` 为 10 分钟、`/api/proApi` 代理 `fetch` 默认 300s。
  - **物理上限说明**：MongoDB 服务端单事务默认存活上限 `transactionLifetimeLimitSeconds` 为 60s（若未在 mongod 侧调高，单人超大规模集合仍可能触达服务端上限）。

## 后续优化方案（单独 PR 推进）

当大客户出现单离职成员名下/ACL 挂载万级以上 `dataset_collections` 场景时，基于现有 `packages/dal/redis/bullmq`（参考 `teamDelete` / `datasetDelete`）演进为「同步安全切离 + MQ 异步长尾」两段式：

1. **同步短事务（强一致安全边界）**
   - 校验目标接收人有效性，锁定成员离队状态（防重入/恢复 `active`）；
   - 立即停用个人 API Key、清理成员组/组织关系，并在 `afterCommit` 踢出全站登录会话；
   - 同步完成轻量资源（成员组 owner、应用/外链、应用 API Key、知识库、技能与非集合 ACL），保证接收人工作台立即可见；
   - 写入持久化交接任务并投递 BullMQ 任务（仅承接海量集合所有权与集合 ACL 长尾）。
2. **BullMQ Worker 异步消费（分批幂等小事务）**
   - 按 500 条 `_id` 游标拆分为独立小事务，逐批执行 `transferMemberCollections` 与集合 ACL 合并/清理，支持断点续跑与自动重试；
   - 若消费期间指定接收人已失活（离职/停用），自动回退到当前团队活跃所有者；
   - 全部批次完成后更新任务状态、清缓存并补记审计日志；提供失败告警与重试补偿入口。

## 待办清单

- [ ] 设计持久化交接任务表（或复用成员状态机防重入约束），阻断未交接完成前同 `tmbId` 恢复 `active`
- [ ] 在 `packages/dal/redis/bullmq` 注册成员资源长尾交接队列与 Worker
- [ ] 将 `transferMemberCollections` 与集合 ACL 合并/清理拆分为可独立提交的幂等批次，处理消费期接收人失活回退逻辑
- [ ] 补齐中断恢复、并发同步冲突、接收人中途离职等集成测试
