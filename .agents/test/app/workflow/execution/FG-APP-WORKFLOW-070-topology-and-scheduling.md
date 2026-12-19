---
case_version: 1
id: "FG-APP-WORKFLOW-070"
title: "工作流拓扑、调度顺序与版本入口"
business: "app/workflow/execution"
types: [api, integration]
category: basic
scenario: success
priority: P0
status: ready
tags: [workflow-foundation, scheduling, fan-in, branch, cycle, draft-publish, checkpoint, user-select, i18n, 覆盖异常场景, 覆盖并发场景, 覆盖基础场景, 覆盖边界场景]
evidence: [response, database]
sources:
  - projects/app/src/global/core/workflow/publish.ts
  - packages/workflow-core/src/validation/cycles.ts
  - packages/service/core/workflow/dispatch/index.ts
  - packages/service/core/workflow/dispatch/queue.ts
  - packages/service/core/workflow/dispatch/schedule/plan.ts
  - packages/service/core/workflow/dispatch/schedule/signals.ts
  - packages/service/core/workflow/dispatch/interactive/userSelect.ts
  - packages/service/core/workflow/dispatch/interactive/formInput.ts
  - packages/service/core/workflow/dispatch/loopRun/runLoopRun.ts
  - packages/service/core/workflow/dispatch/child/runApp.ts
  - packages/service/core/chat/saveChat.ts
  - packages/service/core/chat/chatItemSchema.ts
  - packages/global/core/workflow/checkpoint/type.ts
  - projects/app/src/pages/api/core/workflow/debug.ts
  - projects/app/src/pages/api/v1/chat/completions.ts
  - packages/service/core/workflow/dispatch/tools/runIfElse.ts
  - packages/service/core/workflow/dispatch/tools/runUpdateVar.ts
  - packages/service/core/workflow/dispatch/tools/textEditor.ts
  - packages/service/core/workflow/dispatch/init/workflowStart.tsx
  - packages/global/common/workflow/condition.ts
  - packages/global/core/workflow/runtime/utils.ts
  - projects/app/src/pages/api/core/chat/chatTest.ts
  - projects/app/src/pages/api/core/app/version/publish.ts
  - projects/app/src/pages/api/v2/chat/completions.ts
routes: ["POST /api/core/workflow/debug", "POST /api/v1/chat/completions", "POST /api/core/chat/chatTest", "POST /api/core/app/version/publish", "POST /api/v2/chat/completions"]
related: [FG-APP-WORKFLOW-013, FG-APP-WORKFLOW-040, FG-APP-WORKFLOW-060, FG-APP-WORKFLOW-068, FG-APP-WORKFLOW-069]
automation:
  - runner: node
    script: .agents/test/app/workflow/execution/FG-APP-WORKFLOW-070.mjs
    items: [C1, C2, C3, C4, C5, C6, C7, C8, C9, C10, C11, C12, C13, C14]
baseline: "1f48b928c2303c2ab08173e592b1caa78cf1b951"
---

# 工作流拓扑、调度顺序与版本入口

## 用例简介

工作流需要按连线和条件执行，而不是碰巧返回正确文本。通过有外部计数和门控证据的串行、分叉汇合、条件嵌套及有出口回环，验证节点不会提前执行、重复执行或执行未选路径；再对照编辑测试入口和发布版本，确认运行的是用户选择的图。

## 前置准备

- 使用真实主站和 Pro，记录运行目录及 commit，确认确实包含本 PR。Mongo/PG/Redis 使用独立测试环境或本地开发环境的本轮专属测试团队，不创建本机数据库或清理 Dev 业务数据；仅创建本轮独立测试团队内的应用、版本和会话，不改共享并发上限/SSRF/模型配置。
- 导入 `basic-dataflow`、`basic-fan-in`、`basic-branch`、`basic-cycle` JSON，绑定 `__GATE_URL__` 为主站可访问的 `workflow-fixture-server.mjs` 地址。计数 `/count` 记录 body.node、runId；`/fast`、`/slow` 分别以 `<RUN>-Fast`、`<RUN>-Slow` 占位，通过 `POST /release` 的 body.runId 单独放行。
- C2 记录实际团队节点并发能力；需要至少两个 HTTP 分支能同时到达 gate，否则该并发变体阻塞，不能通过调高共享 dev 配置解决。release 在 finally 中执行，避免失败后遗留占位连接。
- 问题使用 `fgtest-<RUN>-<场景>-<变体>`，每变体新 chatId，C8 的每个变体、C12 至 C14 的每个场景内沿用同一 chatId；C6 对同一 App 连续切换版本，但每次聊天也用新 chatId，排除历史变量影响。先保存实际发布图及版本 ID。
- 主调用使用真实 `POST /api/v2/chat/completions`，stream=true、detail=true；编辑测试使用 `POST /api/core/chat/chatTest`，传实际 appId、nodes、edges、chatConfig、messages、chatId 和独立 responseChatItemId。它执行请求图，需要写权限，不能当节点 Debug 接口调用。
- gate 到达每秒轮询、最长 30 秒，完整运行最长 120 秒。持续读取 gate observations、SSE 和节点详情，按当前 RUN 精确筛选；需要库证据时限定 teamId/sourceType/appId/chatId，响应按 id/parentId 合并后比较执行次数，不统计物理增量行数。
- 每变体恢复相应模板并清空本轮 gate 计数（或使用新 RUN 隔离）。结束后通过正常删除入口清理本轮应用和会话，等待其自身异步清理，不删除已有数据。

- C7 和 C9 需要配置本轮服务依赖文件。通过 workflow-service 直接调用生产 runWorkflow 和真实写入器，不替换节点回调。C7 在已发布的合法宿主应用上注入运行时拓扑和预算，仅验证内核，不测编辑器。C9 从真实暂停结果序列化后分别恢复，变体独立，不能复用已消费的上下文。
- C8 至 C11 用生产节点模板构图，计数器 n 和 inner 初值为 0。C8、C10、C11 创建并发布各自应用，使用真实聊天入口。审批通知为本地文本节点，不向第三方发送消息。C11 只在本次请求覆盖 NEXT_LOCALE，不修改登录状态文件。
- C12 至 C14 在同一 chatId 下回答当前卡。按团队、应用和会话读取 chatitems 及节点记录。检查已提交状态、当前卡的 schedule 和 pending，未答分支保留原 nodeResponseId，新卡使用新 interactiveId。存在待答卡时不执行最终 Reply，完成后没有可恢复的卡片。

- C2、C3 和 C4 先移除孤立的 Unreachable 并发布，再直接向发布接口提交带该节点的完整夹具。核对业务错误、正式版本保留的节点集合，随后只运行已发布的修正图。C7 单独覆盖旧图中孤立节点的运行行为。
- C11 先移除 B → A 建立合法版本，再正式发布含回边的图。检查发布被拒且正式版本指针未变。只在本轮登记的 FG-TEST 应用内，按团队、应用和刚发布的版本 ID 为该版本补回这一条边，构造历史版本。清理时随该应用一起删除。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础；发布 `basic-dataflow` | 传问题 Q，执行 Start → Compose → Remember → Reply。分别读取 Compose 输出、Remember 更新结果、Reply 和最终会话变量；同一 App 新会话再传不同问题 Q2。 |
| C2 | 并发汇合；`basic-fan-in`，两个门控均到达 | 两路分别在 gate 后写入 a=Fast 和 b=Slow，同时把 stamp 改为各自分支名。只放行 Fast，等待 FastValue 完成，继续保持 Slow 31 秒，检查当前事件和 gate 记录后再放行 Slow。恢复原图和新 RUN，反向先放行 Slow，再放行 Fast。Merge 只有一个实例。 |
| C3 | 条件与首个命中；`basic-branch` | 原图 n=5/15/25，flag=true，各自新会话；n=5 同时符合 low 与 mid，观察首个分支。再将 low 条件改成 `n<10 AND flag==true`，以 n=5,flag=false 对照；将 AND 改 OR，以 n=15,flag=true 对照。 |
| C4 | 嵌套跳过传播；恢复 `basic-branch` | 分别传 n=5,flag=false 和 n=15,flag=true；在第二组中 Nested 整段被跳过。观察四条候选路径到 Merge 的最终状态、外部计数和被拒的孤立节点。 |
| C5 | 有出口回环；`basic-cycle`，n 初始 0 | 执行 Start → Increment(+1) → Count → Continue；n<3 时回到 Increment，否则到 Reply。再以新会话 n=2 对照。模板有合法条件出口；若编辑器拒绝合法图，记录产品失败，不绕过校验伪造发布成功。 |
| C6 | 版本切换；恢复 `basic-dataflow` | 发布 Compose 前缀 V1，记录版本；编辑测试请求体把 Compose 改 V2，但不发布，分别执行 chatTest 和正式聊天。然后通过正常发布接口发布 V2，再执行正式聊天。三次正式/测试运行均保存其实际图/版本与各自 chatId。 |
| C7 | 运行时边界，每图独立预算 | 判断 n<0，未选侧为两级链或无出口环，选中侧到 Reply，给 3 步。改为 n<1，同一出口先连通知再连闭环。另测同口回连并外发、所有条件都回连、有出口但条件始终为真（4 步）、Join 缺 Missing 入边且有孤立节点、操作额度 1。 |
| C8 | 用户审批与跨循环汇合 | Start 并发备货和出卡。同一 chatId 提交、退回、退回、通过。首次退回前只改 Notify 名称并发布，第二次退回前只开启 Notify 的错误捕获并发布。退回口同时回连审批和通知，通知与备货汇合，通过口发货。每次读回聊天记录。另开会话，在首张卡挂起后新增未连线选项并发布，用中文提交旧卡，再发送普通消息。 |
| C9 | 循环中段恢复与调试 | Start → Edit → Select，退回经 Notify 回到 Edit，通过到 Reply。直接 Debug Select。以出卡时的断点对照删除出口边、原图退回再通过、去掉 dag.schedule 的旧断点提交退回。另测两个选项分别经 Notify、Reply 回到 Select 的菜单，连续选择退回和通过。 |
| C10 | 多循环作用域 | 外层 2 轮，每轮清零并运行内层 2 轮。另测两个各 2 轮的独立循环汇合，以及双入口共用判断器，同时回连两支直到 n=2。 |
| C11 | 确定性死循环错误 | 用 A → B → A，B 同口外发 Reply。分别请求 v1/v2 的流式与非流式聊天，每组无语言 Cookie 和 zh-CN 各一次。 |
| C12 | 双人会签与重审 | 编辑后并行出 Legal、Risk 两张卡。第一轮依次通过、退回，Risk 退回时发通知并回到编辑。第二轮两人均通过。 |
| C13 | 补件后重新分流 | 以 n<1 进入表单。提交批次 A，标准化后并行归档和核验，核验后选择退回，重置 n 并回到判断。再填 B 并选择通过，n 加一后重新判断。 |
| C14 | 循环内调用交互子应用 | 发布含审批自回连和回执的子应用。父图依次处理 A、B 两项，当前项作为子应用输入。A 先退回再通过，B 直接通过。 |

## 预期结果

公共断言：用“已执行节点集合、每节点业务调用次数、依赖完成先后及最终输出”共同验收，不依赖两条独立分支的绝对启动顺序。未选分支不能发生真实 HTTP 副作用；被 skip 的节点不产生成功执行详情。普通成功调用最终应完成，不能以无输出或超时当作跳过。错误路由、容器空值/break/retry、父子预算/深度和逐阶段 Debug 复用 WORKFLOW-068，不再复制矩阵。

| 子场景 | 特有预期 | 证据获取方式 |
| --- | --- | --- |
| C1 | 四节点各执行一次；Compose=V1:Q，Remember 后 a=V1:Q，Reply 为 `a=V1:Q\|node=V1:Q`。Q2 得到对应 Q2 的结果，不读到 Q 的节点输出；Reply 在 Remember 完成后才解析参数。 | 节点输出/更新详情、最终响应及 chats.variables.a。 |
| C2 | 单独一侧完成时，Merge 和 Reply 尚未执行。Slow 等待超过 30 秒仍正常完成，SSE 返回 [DONE] 且无错误事件。两侧完成后 Merge 外部调用恰好 1 次，Reply=FAST\|SLOW。两次均保留 a=Fast、b=Slow，stamp 由后完成的分支覆盖，依次为 Slow 和 Fast；Unreachable 调用始终为 0。不能要求 Merge 等待所有入边都 active：条件跳过的对照由 C4 验证。 | 两次释放前后 observations 快照、FastValue/SlowValue/Merge/Reply 节点实例与完成事件；保留门控时间线。 |
| C3 | 原图依次只执行 LowTrue、Mid、High，Merge 各 1 次。n=5 首个 low 命中，不能再执行 mid；AND 对照只执行 Mid，OR 对照只执行 LowTrue。Choose 输出展示标签 IF / ELSE IF 1 / ELSE，但连线按稳定 branchId low/mid 激活，不能混用标签作端口。 | 各组 Choose.ifElseResult、真实外部 node 计数精确集合、发布 JSON。 |
| C4 | n=5,false 只执行 LowFalse；n=15,true 只执行 Mid，Nested/LowTrue/LowFalse 均无实际执行，High 也无副作用。Merge 不因跳过分支永久 waiting，也不因多条 skipped 边重复运行，恰好 1 次；Unreachable=0。 | 分支节点详情和 gate 精确调用集合，终态与最终 Reply。 |
| C5 | 初值 0 时 Count 依次收到数字 n=1,2,3，Increment/Count/Continue 各执行 3 次，Reply 仅 1 次且 DONE:3；初值 2 时这三节点各 1 次。没有同一节点重叠执行、过早结束、额外第四轮或读取旧输出。 | Count 的有序 body.n、同 nodeId 的独立响应实例、最终变量及 Reply；不把多次合法迭代误报重复执行。 |
| C6 | 未发布 V2 时 chatTest 返回 V2，正式聊天仍 V1；发布 V2 后正式聊天变 V2。两个入口均按实际图完成参数传递，不是只显示编辑器状态；测试聊天不能暗中切换 App 发布版本。 | 发布接口返回、版本 ID/实际图、三阶段请求响应与各会话证据。 |
| C7 | 跳过链和环均只扣 Start、Check、Reply 三步。条件激活闭环时止于 Check，通知不执行且剩余一步。必死环零执行，可退出环耗尽 4 步。仅报告 Join 缺 Missing 的完整边标识。操作耗尽时零执行且保留业务步数。 | 逐图记录节点集合、剩余步数、精确错误键和 blocked 列表。 |
| C8 | 两次发布均确认配置已更新且原卡可恢复。每次退回再出卡，通知累计 0、1、2、2 次，文本为通知:退回。Start 和备货各一次，汇合与发货仅最终各一次，汇合不读上轮退回值，回复发货:通过。新增选项后旧卡提示“工作流断点已发生变化，请重新运行”，不派发节点，原卡已提交且不再参与恢复。下一条普通消息才从入口重新出卡。 | 发布版本、SSE、卡片、节点详情与断点快照。 |
| C9 | 中段调试直接出卡。变图和缺少调度游标的旧断点均报 checkpoint_plan，零执行且不再挂起。当前断点退回时 Notify 读到退回，通过时只执行 Select 和 Reply，回复发货:通过。菜单只执行选中的分支，每次重新出卡，三张卡 ID 不同。 | Debug 节点响应、服务断点与实际执行集合。 |
| C10 | 嵌套图外层和重置各 2 次，内层及其判断各 4 次。独立图各循环体和判断各 2 次，交叉图两支和共同判断各 2 次。三图各一次 Start、一次 Reply，结果 2/2。 | 核对全部节点实例 ID、执行次数、会话变量和最终输出。 |
| C11 | 直接发布闭环失败，原发布指针保持不变。历史版本运行时无语言偏好返回 The workflow contains an infinite loop. Fix it and try again.，中文返回“工作流存在死循环，请修改后重试”。无翻译键泄漏，无正常结束帧，节点零执行。 | 八次请求的 JSON 或 SSE 错误帧，以及按 chatId 查询的节点详情。 |
| C12 | 两轮队列均从 Legal、Risk 变为只剩 Risk。第二轮两张卡均使用新 ID。两次编辑、四次审批、退回所在轮开始累计一次通知，最终仅一次发货，结果为发货:通过/通过。 | 五轮聊天的卡片、断点队列和全部节点实例。 |
| C13 | 队列按表单、选择交替两次。核验与归档在首轮只收到 A，补件后各增加一次 B，三次判断后 n=1，最终回复归档完成:1。 | 五轮卡片和断点、两支节点文本、会话变量及回复。 |
| C14 | 三次审批各用新卡片 ID。循环起点执行两次，退回时无回执，两次通过后依次增加已审A、已审B，父图只回复一次批次完成。 | 四轮卡片和断点、子应用回执、循环节点及父图回复。 |
