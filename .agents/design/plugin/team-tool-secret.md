# 系统工具团队密钥与个人密钥设计文档

## 1. 背景与目标

目前系统工具的密钥激活方式仅有「系统密钥（`system`）」和「临时密钥（`manual`）」两种。用户在同一个工作流或多个应用中复用同一套工具密钥时，每次都需要手动填写临时密钥，维护成本高且难以统一轮换。

本方案引入 **可复用的命名密钥（个人密钥 / 团队共享密钥）** 能力：

1. 所有团队成员均可在系统工具管理侧（以及编排弹窗内）为需要密钥的工具创建多套命名密钥，并由创建者配置密钥的**可用/分享范围**（仅自己可用，或分享给团队成员可用）。
2. 在工作流编排与 Agent 工具配置中，支持选择自己或团队分享的密钥，并与现有「系统密钥」「临时密钥」完全向后兼容。
3. 底层能力落在主仓：**个人密钥**能力在社区版/个人版与商业版均开放；**团队共享**（协作者 `collaborators` 配置与「团队密钥」分组）仅在商业版（`feConfigs.isPlus`）开放，社区版/个人版仅支持个人密钥、不展示协作者配置且提交时清空 `collaborators`。

---

## 2. 已确认的核心业务规则

> 以下规则已结合技术评审与产品经理（徐文琦）在飞书确认问卷中的答复收口。

| 维度 | 决策 |
| --- | --- |
| **核心归属与权限模型** | **所有密钥均归属创建者个人管理**（因为密钥背后是个人付费凭证）。**团队管理员/所有者不可查看、修改或删除其他成员创建的密钥**。所谓「团队密钥」本质上是创建者配置了**分享范围**的个人密钥。所有团队成员均可创建密钥，无需区分管理员与普通成员的创建入口。 |
| **分享范围（细粒度控制）** | 接入 FastGPT 现有简单资源权限体系（`PerResourceTypeEnum.toolSecret` + `ResourcePermission` 协作者表），支持按**成员 / 群组 / 组织部门**细粒度配置可用范围。协作者仅授予**使用权（`read`）**，不开放写/管理权；无外部协作者时展示「私有」，有任意协作者时展示「共享」。 |
| **密钥数量模型** | **1 对 N 多套命名密钥**。同一工具下，每个成员均可创建多套命名密钥。 |
| **元信息与默认项** | 每套密钥包含：必填 `name`（同工具 + 同创建者维度唯一）、可选 `description`（后端与 API 合约预留支持，当前内联表单为保持精简暂不渲染备注输入框）、分享/可用范围配置、加密存储的 `secretsVal`。不做单独的「设为默认」开关，自动选中时默认取排序第一条。 |
| **加密与编辑覆盖** | 沿用现有系统密钥的 **write-only 脱敏 + 按字段增量覆盖** 策略（复用 `encryptSystemToolSecrets` / `maskSystemToolSecrets` 规则）：后端不向前端回显密文或明文，已配置的密文字段返回占位符（`SystemToolSecretMaskedValue`）；编辑提交时未改动的密文字段保留原加密值，修改则覆盖加密，显式清空则移除该字段；非密文字段（如 `baseUrl`）正常明文回显。 |
| **适用工具与粒度** | 覆盖平台系统工具、团队上传插件及远程调试工具（`debug`），只要工具定义了 `secretSchema` 即可配置。工具集（ToolSet）统一按 **父级 `pluginId`** 绑定（子工具共用）。 |
| **多版本兼容策略** | 密钥按工具维度（`pluginId` + `source`）绑定，**不强绑版本号**。小版本升级无缝复用；若大版本 `secretSchema` 发生不兼容变更，用户可借助 1 对 N 为新旧版本分别命名建套。运行时按节点当前 `version` 的 `secretSchema` 过滤多余字段并校验必填项。 |
| **协作与对外运行归属** | **随应用生效（绑定所选 `secretId`）**。成员 A 将自己有权使用的密钥配置到应用节点后，即视为该应用的参数（A 仅是配置操作人）：<br>1. 团队内其他成员 B 在对话页运行该应用时，**沿用该绑定密钥生效**（不校验当前对话者权限）。<br>2. 外部用户通过分享链接、OpenAPI 或定时触发运行该应用时，**同样允许生效**。<br>3. **取消共享与彻底停用**：取消共享仅收回该密钥的「新绑定 / 列表可见 / 复制应用继承」权限，不中断已经绑进应用的线上节点（保持节点结构纯洁，与「随应用生效」一致）；如需彻底停用已绑定应用，由创建者直接删除该密钥，所有引用节点立即失效并回退未激活态。 |
| **协作者编排页展示** | 成员 B 打开编排页查看该节点时，**显示为已配置状态，并可展示当前所选密钥名称及归属人**（如「xxx 的密钥」），不暴露密钥内部字段值；成员 B 如需修改，只能从自己有权限使用的密钥列表中重选并覆盖。 |
| **快捷新建与激活模式** | 保留「我的密钥 / 团队密钥（仅商业版）/ 系统密钥 / 临时密钥」共存（首次未配置默认优先级：`我的密钥（个人密钥） > 团队共享密钥（商业版） > 系统密钥 > 临时密钥`）。团队自安装插件（`source` 为 `teamId:...`）不支持「系统密钥」。编排/Agent 密钥弹窗内**支持直接新建密钥**，且所有成员统一入口。 |
| **计费规则** | 仅 `system` 模式收取 `systemKeyCost`；个人/团队共享密钥及 `manual` 均无价格、不收取系统密钥积分费用。 |
| **删除与版本不兼容表现** | 1. 允许创建者直接删除密钥（删除前二次确认，提示影响引用该密钥的应用），不做全库强引用拦截。<br>2. **密钥被删除失效时**：引用该密钥的节点/插件**回到未激活状态**（运行时报错）。<br>3. **工具升级导致所选密钥缺少新版本必填字段时**：插件**回到未激活状态**；在「我的密钥」与「团队密钥」列表中，**缺少必填字段的不可用密钥均置灰不可选**（附缺失字段提示）。 |
| **导出、模板、导入与复制** | 1. **导出 / 发布模板**：开启「过滤敏感信息」导出或发布为模板时，清除节点中的 `secretId`（重置为未激活状态）。<br>2. **客户端 JSON 导入清理**：导入工作流/Agent JSON 时，客户端批量校验导入节点及子工具引用的 `type: 'team'` 密钥是否在当前用户可用范围内；无权访问（如跨团队未勾选过滤导出的 JSON、他人私有或已删除密钥）以及团队插件误带的 `type: 'system'` 配置自动清空为未激活态；有权保留的引用保持不变。<br>3. **同团队复制应用**：**按复制者的权限重新过滤一遍**（与复制应用过滤无权限嵌套应用的逻辑一致）——复制者有使用权限的密钥（自己创建的，或分享范围覆盖复制者的）保留 `secretId`；无使用权限的他人私有密钥及团队插件上的非法 `system` 绑定清除为未激活态。 |
| **版本归属** | 社区版/个人版仅开放**个人密钥**（无团队密钥分组，不可配置 `collaborators`）；商业版（`feConfigs.isPlus`）完整开放个人密钥与团队共享密钥。 |

---

## 3. 前端交互与 UI 设计（基于 Figma 设计稿）

参考设计稿：[FastGPT 产品设计稿 — 系统工具三期（`node-id=24584-2046`，`Section 6`）](https://www.figma.com/design/9NHOLJnaJjtBijBNcHKhoK/FastGPT-%E4%BA%A7%E5%93%81%E8%AE%BE%E8%AE%A1%E7%A8%BF?node-id=24584-2046&t=PBfXB9iAuThtc4Qc-1)。

> 与设计稿完全对齐：「团队共享」区域采用细粒度协作者标签展示 +「管理」协作者配置弹窗（支持成员/群组/部门），仅授予使用权。

### 3.1 系统工具管理页（`/dashboard/systemTool`）

- **入口位置**：点击工具卡片在右侧打开工具详情抽屉（`ToolDetailDrawer`），抽屉内保留「**密钥激活**」信息行：
  - 无需密钥的工具：显示「免激活」。
  - 需要密钥的工具：该行配上下 `1px` 分割线，左侧展示「密钥激活」（不显示「需要激活」标签），最右侧展示「管理密钥」按钮，点击打开「**密钥激活**」弹窗（管理视角，无 Radio 选择框）。
- **「密钥激活」弹窗结构（3 个分组，与编排弹窗复用 `ManagedToolSecretsList`）**：
  1. **我的密钥**（右上角 `+ 添加`，不展示「教程」外链）：
     - 列表展示当前用户创建的全部密钥卡片：左侧为密钥名称 + 标签（`私有` 灰色标签 / `共享` 绿色标签）。
     - **Hover 与焦点交互**：鼠标悬停或键盘聚焦在某条「我的密钥」卡片上时，卡片边框高亮，右侧展示 `编辑` 与 `删除` 图标按钮（删除需二次确认）。
     - **内联新建/编辑表单（`InlineSecretForm`）**：点击 `+ 添加` 或 `编辑` 时，直接在列表顶部/原卡片位置展开内联编辑卡片（不弹二级嵌套 Modal），包含：
       - 密钥名称（必填，标准白底输入框）
       - 密钥值（按 `secretSchema` 渲染各标准白底输入框，不提供「粘贴」按钮；编辑态密文字段显示已配置占位，按字段增量覆盖）
       - 团队共享（**仅商业版展示**，复用 `CollaboratorContextProvider` + `MemberModal` + `MemberListCard` 支持成员/群组/部门细粒度配置；社区版隐藏且提交空数组）
       - **会话内存草稿缓存**：新建表单按 `(teamId, tmbId, parentPluginId, source)` 在前端内存缓存未保存草稿，关闭/取消重开时自动保留已填内容，提交成功或清空表单后清除
       - 底部 `取消` / `保存` 按钮
     - **统一空态**：仅当「我的密钥」「团队密钥」与有效「系统密钥」均为空且未处于新建态时，展示标准 `<EmptyTip>`（「您还没有密钥，请先添加」）；存在团队密钥或系统密钥时不展示空态。
  2. **团队密钥**：
     - **仅商业版且存在其他成员共享的密钥时展示**，无数据时整组隐藏（不显示空态占位）。
     - 只读展示团队内**其他成员**设为「共享」的密钥列表：左侧为密钥名称，右侧为创建者头像与名称（无编辑/删除操作）；缺少当前版本必填字段时卡片置灰并附缺失字段告警提示。
  3. **系统密钥**：
     - 仅在平台管理员已配置系统密钥且工具非团队自安装插件（`!isTeamPluginSource(source)`）时展示，只读呈现说明文案与积分价格提示（如「需要额外支付密钥价格（N 积分/次）」）；未配置系统密钥或团队插件时不展示该分组。

### 3.2 工作流编排与 Agent 工具配置（`SecretInputModal`）

- 点击需要密钥的工具节点/工具卡片打开「**密钥配置**」弹窗（选择视角，带 Radio 单选与底部 `取消` / `确认` 按钮）。
- **「密钥配置」弹窗结构（4 个分组，托管密钥部分复用 `ManagedToolSecretsList`）**：
  1. **我的密钥**（右上角 `+ 添加`）：
     - 有数据时：Radio + 密钥名称 + `私有` / `共享` 标签，支持 hover/焦点直接编辑与删除，以及点击 `+ 添加` 在弹窗内展开内联表单新建并立即选中。
     - 统一空态：仅当「我的密钥」「团队密钥」与有效「系统密钥」均为空且未处于新建态时，展示标准 `<EmptyTip>`（「您还没有密钥，请先添加」）；若存在团队密钥或系统密钥则不展示空态。
  2. **团队密钥**：
     - **仅商业版且存在共享密钥时展示**，无数据时整组隐藏（不展示空态占位）。
     - 有数据时：Radio + 密钥名称 + 右侧创建者头像与名称（展示其他成员共享的密钥）；缺少当前工具版本必填字段的团队密钥在列表中**置灰不可选**（附缺失字段 Tooltip 提示）。
  3. **系统密钥**：
     - 仅管理员配置了系统密钥且工具非团队自安装插件时展示：Radio + 说明文案 + 积分价格提示；无系统密钥或团队插件时隐藏该分组。
  4. **临时密钥**：
     - Radio + 「临时密钥」+ `教程` 链接 + 描述（「临时密钥保存在本应用中，仅供该应用使用」）+ 按 `secretSchema` 渲染的手工输入框（工作流中保留现有变量引用 `ref` 切换能力）。
- **特殊状态表现**：
  - **协作者查看他人私有密钥**：节点当前绑定了其他成员的私有密钥（且密钥仍存在并满足当前版本必填字段）时，编排态显示为已配置，弹窗内呈现脱敏已选状态（展示密钥名称与归属人，如「xxx 的密钥」，不暴露密钥字段值）；协作者改选其他可用密钥并确认即覆盖。
  - **密钥已删除 / 工具升级缺必填字段**：对应节点/插件自动回到**未激活状态**；打开弹窗重选时，缺少当前工具版本必填字段的密钥在列表中**置灰不可选**（附缺失字段提示）。

---

## 4. 数据模型与契约设计

### 4.1 枚举与节点配置结构

在 `packages/global/core/app/tool/systemTool/constants.ts` 中，`SystemToolSecretInputTypeEnum` 已预留 `team`（`@unimplemented`）。

由于产品已明确「团队密钥本质是带分享权限的个人密钥」，**节点引用只需记录唯一 `secretId`**，无需在节点侧硬编码区分「分享前/分享后」状态（避免创建者把某套密钥从「仅自己」改成「分享给团队」或收回分享时，导致已有应用节点的 `type` 失配）：

```ts
export enum SystemToolSecretInputTypeEnum {
  /** 系统密钥（平台管理员配置） */
  system = 'system',
  /** 团队/个人托管命名密钥（通过 secretId 引用，具体可见性由密钥自身的分享范围决定） */
  team = 'team',
  /** 临时密钥（节点内手工配置） */
  manual = 'manual'
}
```

工作流/Agent 节点的 `system_input_config` 值结构收敛为判别联合：

| `type` | 节点存储结构 | 说明 |
| --- | --- | --- |
| `system` | `{ type: 'system' }` | 使用平台管理员配置的系统密钥（团队自安装插件不支持） |
| `team` | `{ type: 'team', secretId: string }` | 引用托管命名密钥（含个人密钥与团队共享密钥，UI 可按归属/范围分组展示） |
| `manual` | `{ type: 'manual', value: Record<string, SecretValueType \| ...> }` | 节点内临时密钥（支持静态值与工作流变量引用 `ref`） |

> 注意：
> 1. 若 UI 交互最终希望在单选层区分「个人密钥」与「团队密钥」两个 Tab，前端按密钥的归属/分享范围分组即可，底层节点存储统一为 `{ type: 'team', secretId }`，彻底消除分享状态变更引起的数据漂移。
> 2. 托管命名密钥配置在工具维度，脱离具体工作流上下文，因此其 `secretsVal` **仅支持静态值**，不支持工作流变量引用（`ref`）。

### 4.2 持久化集合 / 表设计（多库 DAL）

遵循仓库多库仓储架构（MongoDB + OceanBase 4.3+ / SeekDB），新增工具密钥仓储（如 `ToolSecretRepo`），Mongo 集合名建议为 `plugin_tool_secrets`（OceanBase 对应表 `plugin_tool_secrets`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `_id` / `id` | ObjectId / String | 密钥唯一 ID（节点中记录为 `secretId`） |
| `teamId` | ObjectId / String | 所属团队 ID（必填） |
| `tmbId` | ObjectId / String | **唯一管理归属人**（创建者成员 ID，仅本人可编辑/删除/改分享范围；团队管理员不可越权） |
| `pluginId` | String | 规范化后的父级工具 ID（ToolSet 统一存父级 `pluginId`） |
| `source` | String | 工具来源（如 `system`、`teamId:...`、`debug:tmbId:...`），隔离不同来源的同名插件 |
| `name` | String | 密钥名称（必填，trim 后 1~64 字符） |
| `description` | String (optional) | 密钥备注/描述 |
| `secretsVal` | Object / JSON | 按 `secretSchema` 加密后的键值对象（密文字段为 `{ secret: string }`，非密文字段为明文标量） |
| `createTime` | Date | 创建时间 |
| `updateTime` | Date | 更新时间 |

> 细粒度分享关系由 `ResourcePermission`（`resourceType: PerResourceTypeEnum.toolSecret`）维护，仅写入 `ReadRoleVal`（使用权）。权限校验中 `isOwner` 严格判定为 `String(secret.tmbId) === String(tmbId)`，不继承团队 Owner 权限。

**托管索引规划（遵循 `fg_<table_short>_<purpose>` 规范）**：

- `fg_tool_secret_owner_name_uniq`（Unique）：`{ teamId: 1, tmbId: 1, source: 1, pluginId: 1, name: 1 }` — 同一创建者在同工具下密钥名称唯一（天然兼容 MongoDB 与 OceanBase）
- `fg_tool_secret_owner_tool`：`{ teamId: 1, tmbId: 1, source: 1, pluginId: 1, createTime: -1, _id: -1 }` — 按工具查询本人创建的密钥列表（结合上层从 `ResourcePermission` 查出的 `sharedSecretIds` 做 `$or: [{ tmbId }, { _id: { $in: sharedSecretIds } }]`）

---

## 5. 服务端架构与核心链路

### 5.1 统一密钥解析器（收口双处调度）

当前系统工具运行时解密分布在两处：
- `packages/service/core/workflow/dispatch/child/runTool.ts`
- `packages/service/core/workflow/dispatch/ai/agent/sub/tool/index.ts`

新增统一的服务端解析函数（如 `resolveSystemToolInputConfig`），由上述两处共同调用，消除分叉：

1. **`manual`**：走现有 `resolveToolInputValues`（支持密文解密与工作流 `ref` 解析）。
2. **`system`**：若 `source` 为团队自安装插件（`teamId:...`）则拒绝执行；非 `debug` 来源时读取 `tool.secretsVal ?? {}`。
3. **`team`（托管命名密钥）**：
   - 校验 `secretId` 非空，按 `{ _id: secretId, teamId, source, pluginId: parentPluginId }` 查询记录；**不校验当前对话触发者 `runningUserInfo.tmbId === secret.tmbId`**，确保同团队成员对话、分享链接、OpenAPI、定时触发均可正常使用已绑定到该应用的密钥。
   - 若记录不存在（已被创建者删除），抛出明确业务错误（如「所选密钥不存在或已被删除」）。
   - 调用 `decryptSystemToolSecrets` 解密 `secretsVal`。
   - **按当前节点 `version` 对应的 `toolDetail.secretSchema`（`inputList`）过滤与校验**：
     - 仅提取 `inputList` 中声明的 key，自动忽略多余/旧版本废弃字段；
     - 若存在 `required === true` 且缺失有效值的字段，抛出明确错误提示「当前密钥缺少该版本工具所需的必填配置项」。
4. **计费判断**：统一判断是否收取 `systemKeyCost`（仅 `type === 'system'` 时收费，`team` 与 `manual` 均不收费）。

### 5.2 节点保存、校验、激活态与脱敏对称入口

为保证读/写/校验/导入/导出/复制规则一致，以下位置需同步适配：

- **`packages/service/core/app/tool/secretConfig.ts`（`formatToolInputSecrets`）与 `packages/service/core/plugin/secret/nodeGuard.ts`**：
  - `type === 'team'` 时，清理残留 `value` 字段，仅保留纯洁的 `{ type: 'team', secretId }`。
  - **团队自安装插件禁止 `system` 密钥**：节点保存、复制、对话首页设置及运行前校验均拦截团队自安装插件（`source` 为 `teamId:...`）配置 `type: 'system'`。
  - **节点保存与未持久化调试越权校验（防篡改 `secretId`）**：保存应用/工作流、工作流模式切换（`transitionWorkflow`）、对话测试（`chatTest`）、单步调试（`workflow/debug`）以及商业版对话首页设置/运行（`chat/setting/update`、`chatHome`）时，若某节点新增或修改了 `secretId`（与原应用草稿或 `ChatSetting` 中该节点原有的 `secretId` 不同），必须校验当前编辑者对该新 `secretId` 拥有使用权限（本人创建或分享范围覆盖当前编辑者）；若未修改原有 `secretId`，则允许协作者保存或调试，保留原配置者绑定的私有密钥。`transitionWorkflow` 在 `createNew: true` 新建应用时，与复制应用保持一致，按操作人权限剥离无权访问的 `secretId`。
- **编辑态激活判断与失效/版本不兼容回退**：
  - `packages/global/core/app/formEdit/utils.ts`（`isToolInputValueConfigured`）做静态结构检查（`type === 'team'` 需存在非空 `secretId`）。
  - 在编排页加载工具密钥列表/节点状态时，结合后端返回的密钥可用性校验：若节点引用的 `secretId` **已不存在（被删除）**或 **缺少当前工具版本必填字段**，前端将插件标记为**未激活状态**，且在密钥选择列表中将缺必填字段的密钥（含个人密钥与团队密钥）置灰不可选。
- **`packages/workflow-core/src/template/valueSchema.ts`（`getNodeInputValueSchema`）**：
  - `oneOf` 补充 `team` 分支：`{ type: 'team', secretId: string }`。
- **`packages/workflow-core/src/template/inputValue.ts`（`getWorkflowInputValueForValidation`）**：
  - 当 `type === 'team'` 且历史残留 `value` 时，投影移除不消费的 `value`。
- **应用导出、模板、导入与复制**：
  - **显式未激活态与跨版本滚动升级兼容**：复制、JSON 导入和脱敏导出清除原绑定时，统一通过 `createUnconfiguredSystemToolInputConfig()` 写入 `{ type: 'manual', value: {} }`，不新增枚举值也不附加额外顶层字段。新版通过 `isUnconfiguredSystemToolInputConfig` 识别为显式未激活态（有必填项时运行报错、仅可选项时不回退平台密钥且 `useSystemKey: false`）；旧版（v4.18.1）在同库滚动升级或回滚期间，执行器落入既有 `manual` 分支且 `value` 为空（绝不回退平台系统密钥或产生系统密钥费用），且旧版 `workflow-core` 的 `additionalProperties: false` 画布校验器也能正常通过试运行与发布。
  - 开启 `filterSensitiveInfo` 导出或发布模板时，简易应用与工作流共用 `sanitizeSystemToolInputConfigForExport`：`system` 模式保留 `{ type: 'system' }`（清理历史残留 `value`），`team` 绑定重置为显式未激活态，`manual` 清除明文/密文并通过 `getSecretReferenceValue` 将合法引用重建为 `{ ref }`。
  - **客户端 JSON 导入清理（`sanitizeImportedWorkflowSecrets`）**：导入工作流/Agent JSON 时，客户端合并去重查询各工具可用密钥列表，自动清空当前用户无权访问的 `team` 引用以及团队自安装插件误带的 `system` 配置；对有权访问的绑定直接保留。
  - **同团队复制应用**：遍历节点（含 Agent 子工具）引用的 `secretId`，批量校验当前复制者是否对该密钥有使用权限（创建者本人或分享范围覆盖复制者）；有权限则保留，无权限则清除 `secretId` 使节点回到显式未激活态，同时清理团队插件上的非法 `system` 绑定。
- **`fastgpt-pro` 兼容排查**：
  - 核查 `fastgpt-pro/admin/src/pages/api/core/chat/chatHome.ts` 及对应 `detail` / `update` 路由中对 `system_input_config` 的脱敏与回填逻辑，确保 `team` 分支不被误当作 `manual` 处理。

---

## 6. API 合约规划

在 `packages/global/openapi/core/plugin/team/secret/` 声明 Zod Schema 与 OpenAPI Path，路由落在 `projects/app/src/pages/api/core/plugin/team/secret/`：

| 接口 | 方法 | 权限 | 职责 |
| --- | --- | --- | --- |
| `/api/core/plugin/team/secret/list` | `GET` | 团队成员 | 按 `(pluginId, source, version?, appId?, selectedSecretId?)` 查询当前用户可用的密钥列表（本人创建的全部密钥 + 分享范围覆盖本人的团队密钥，不含密文），返回每套密钥对目标 `version` 的可用性（`available` / `missingRequiredKeys`）、创建者展示信息（姓名/头像）及 `isOwner` 标记；若传入节点当前已绑定的 `selectedSecretId` 且其属于他人私有密钥，仅在以下两种场景才返回脱敏展示元数据（是否存在、名称、归属人、是否满足当前版本必填字段），防止任意 `secretId` 存在性探测：<br>1. 传入 `appId`、调用方对该应用有读权限且该 `secretId` 确实绑定在对应应用草稿的该工具节点上；<br>2. 未传 `appId`（如团队对话首页工具配置）、调用方具备团队管理权限（`TeamManagePermissionVal`）且该 `secretId` 确实绑定在团队 `ChatSetting.selectedTools` 中 |
| `/api/core/plugin/team/secret/detail` | `GET` | **仅创建者本人** | 获取单套密钥的脱敏编辑详情（密文字段返回 `SystemToolSecretMaskedValue`，非密文字段明文返回，含分享范围配置） |
| `/api/core/plugin/team/secret/create` | `POST` | 任意团队成员 | 新增密钥（含名称、描述、分享范围与 `secretsVal`），按目标 `secretSchema` 校验必填项与名称唯一性，加密存储 |
| `/api/core/plugin/team/secret/update` | `PUT` | **仅创建者本人** | 更新名称、描述、分享范围及 `secretsVal`（按字段增量覆盖，保留占位密文原值） |
| `/api/core/plugin/team/secret/delete` | `DELETE` | **仅创建者本人** | 删除指定密钥 |

---

## 7. 实施待办清单（TODO）

- [x] **阶段 1：底层契约、权限定义与 DAL**
  - [x] 接入 `PerResourceTypeEnum.toolSecret` 与 `ToolSecretPermission`（仅开放 `read` 使用权）
  - [x] 完善 `SystemToolSecretInputTypeEnum`、共享类型与 OpenAPI Schema（含细粒度 `collaborators`）
  - [x] 实现多库 `PluginToolSecretRepo`（Phase 1A MongoDB 集合、托管 `fg_` 索引、包边界与实库契约测试）
- [x] **阶段 2：核心业务与运行时**
  - [x] 抽取统一系统工具密钥解析函数，接入 `runTool` 与 Agent 工具调度，支持按当前版本 `secretSchema` 过滤与必填校验
  - [x] 适配 `formatToolInputSecrets`（含节点保存 `secretId` 防越权校验）、`isToolInputValueConfigured`、`workflow-core` Schema 校验、导出脱敏与复制应用按复制者权限过滤
  - [x] 核查并适配 `fastgpt-pro` `chatHome` 相关逻辑
- [x] **阶段 3：API 路由与服务端测试**
  - [x] 实现 `list` / `detail` / `create` / `update` / `delete` 接口及严格个人管理权限校验
  - [x] 补充仓储单测、密钥解析与多版本过滤单测、复制应用权限过滤单测、API 权限与加密覆盖单测
- [x] **阶段 4：前端 UI（按 Figma 设计稿 `node-id=24584-2046` 实现）**
  - [x] `ToolDetailDrawer` 接入「密钥激活」入口及管理视角弹窗（我的密钥内联新增/编辑/hover 与键盘焦点显现编辑删除、团队密钥只读列表无数据时隐藏分组、系统密钥展示）；后续 UI 交互收口：复用现有 `CollaboratorContextProvider` / `MemberModal` / `MemberListCard` 协作者组件、内联表单采用标准白色输入框且不提供粘贴按钮、工具详情激活行右对齐「管理密钥」并配上下 1px 分割线（不显示「需要激活」标签）、管理弹窗移除「教程」外链、「我的密钥」空态使用标准 `EmptyTip`
  - [x] 工作流编排与 Agent 工具配置弹窗（`SecretInputModal` / `ConfigToolModal` / `SelectedToolCardList` 等）接入 4 分组单选、弹窗内联快捷新建、他人密钥脱敏展示、失效/不兼容回退未激活及不可选置灰
  - [x] 多语言 i18n 文案同步
