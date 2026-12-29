# 定时任务（多任务）

一个应用下可配多个定时任务，各自独立增删与启停；任务配置随应用版本保存，只有已发布版本的配置参与调度。Figma 文件「工作流」页「定时任务」是 UI 依据，本篇覆盖数据模型、版本语义与调度规则。

## 任务模型

任务存在独立集合 `app_scheduled_tasks`，按 `appId + versionId` 关联：

| 字段 | 说明 |
|---|---|
| `appId` | 所属应用 |
| `teamId` | 所属团队 |
| `clientId` | 客户端稳定标识；编辑器工作副本跨保存保持不变，历史行可缺失，读路径回退 `_id` |
| `versionId` | 所属的应用版本 |
| `isPublished` | 是否属于应用当前已发布的版本 |
| `enabled` | 任务自身开关 |
| `nextRunAt` | 下次执行时间；未启用或已到期时为 `null` |

MongoDB 索引（`fg_` 前缀）：

| 名称 | 键 |
|---|---|
| `fg_sched_task_app` | `{ appId: 1, createdAt: -1, _id: -1 }` |
| `fg_sched_task_app_version` | `{ appId: 1, versionId: 1 }` |
| `fg_sched_task_published_due` | `{ isPublished: 1, nextRunAt: 1, _id: -1 }` |

### 版本语义

这是本设计的关键，也是与旧「定时执行」对齐的地方：

- **每个版本保存自己的任务配置。** 保存应用时（手动保存、自动保存、发布、切换版本后保存），该版本的任务记录随版本记录一起写入。切换到历史版本时，弹窗显示的是该版本当时的配置。
- **只有已发布版本的配置会被执行。** 发布时把该版本里已启用的任务标记为已发布并算出 `nextRunAt`；其他版本的任务记录不参与调度。
- **编辑只改工作副本。** 弹窗里的新建、保存、删除、启停都只修改编辑器的工作副本，随应用的保存一起落库。

发布**不做**「把该应用全部任务的 `versionId` 重绑到新发布版本」——那会让历史版本的任务配置全部丢失，切换版本就看不到当时的配置。任务的归属版本在保存时确定，不随发布改变。

### 规则类型

| 类型 | 字段 |
|---|---|
| 按天 | `time` |
| 按周 | `time` + `weekdays` |
| 间隔 | `intervalValue` + `intervalUnit`（minute / hour / day） |
| 一次性 | `runAt` |
| Cron | `cronString`（5 段）+ `cronPrompt`（AI 辅助生成的自然语言描述，非空时摘要展示该描述） |

切换规则类型只保留时区，其余配置重置。

间隔规则按下一个整点（给定时区内的 0 分）对齐，之后每 `intervalValue` 个 `intervalUnit` 执行一次。设计稿未定义起止时间字段，因此规则里没有 `startAt` / `endAt`。

### 草稿态与发布校验

未填完的任务允许随应用保存。取值校验分两层：

- **保存时**只做字段类型校验（`ScheduledRuleDraftSchema`），允许缺时间、缺 cron 表达式。
- **发布时**做完整语义校验（`validateScheduledRule`）：时区非空、按天/按周的时间格式、间隔为整数且在界内、一次性不得早于当前时间、按周需选星期且不重复、Cron 须 5 段、任务名非空。不通过则发布失败，并指出具体的任务和字段。

## 调度

每分钟扫描一次到期任务，按 `isPublished && enabled && nextRunAt <= now` 捞取（单批上限 100）：

1. 先抢 timer lock（`TimerIdEnum.scheduleScheduledTask`，锁 1 分钟）再进入服务层扫描，多副本下同一分钟只有一个实例执行。
2. 胜出者原子推进 `nextRunAt`（CAS 到期望时间）后向 `workflowAsync` 队列投递任务。
3. 执行前确认任务仍属于应用当前已发布的版本，不是则跳过。
4. 到期后无下一次则停用任务。

一次性任务执行后不再调度；上一个已发布版本的任务退出调度。

旧单定时器路径（`scheduleTrigger` job）与多任务路径（`scheduledTask` job）并存：前者按 `appId` 实时读活跃应用的定时配置，后者按 `taskId` 读任务并校验其发布语义。

## 接口

- 保存和发布接口的请求体增加可选 `scheduledTasks`；返回版本详情的接口带上该版本的任务。
- 原有的任务增删改查和启用接口移除，界面不再直接调用任务接口 —— 任务随应用版本一起保存。

## 迁移

迁移任务 `20261225_backfill_scheduled_task_versions` 可重复执行，做三件事：

1. 没有版本 ID 的任务记录：复制到应用的最新版本和已发布版本各一份，已发布版本的那份标记为已发布。
2. 旧的单定时器配置：转换成已发布版本里的一条任务。
3. 校验：没有缺少版本 ID 的记录；已发布且已启用的记录都有 `nextRunAt`。

## UI 约定

弹窗左栏任务列表 + 右栏任务设置（执行计划 / 全局变量 / 预设输入）。实现位于 `projects/app/src/components/core/app/ScheduledTask/`。

- 未选中的任务名用 `gray-modern/600`（`#485264`），行高 21px；选中态用主色。
- 左栏行间距 4px，「新建」按钮高 32px。
- 任务数量上限 20，达到上限时「新建」置灰并提示。
- 配置不完整的任务在左侧列表显示红色圆点。
- 点击启用开关时立即校验，不通过则保持关闭并显示原因。
- 切换到任意版本后，弹窗显示的是该版本的任务配置；仅任务改动也算未保存状态。

`packages/global/core/app/scheduledTask/` 是规则与调度的纯逻辑层，`packages/dal/db/repos/scheduledTask/` 是存储层，两者都按 MongoDB 与 OceanBase 双实现。
