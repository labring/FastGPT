# FastGPT SaaS 界面与交互截图方案

日期：2026-10-15（Asia/Shanghai）

源码基线：`34d7a09b5`

目标站点：https://cloud.fastgpt.cn

阶段：本轮采集与可执行补漏已归档；受身份、套餐、外部服务和运行条件影响的缺口逐项保留，完整范围验收仍需这些前提。

## 已确认的范围

| 项目 | 决定 |
| --- | --- |
| 用途 | 界面与交互复原资料 |
| 终端与语言 | 桌面端、简体中文 |
| 功能范围 | SaaS 租户全功能、公共入口，以及管理员、成员、访客的界面差异 |
| 身份细分 | 按团队角色与资源级读、写、管理、创建者权限分别登记；实际差异决定截图变体 |
| 数据环境 | 专用测试团队，统一前缀 `UI-CAPTURE-20261015` 的独立测试资源 |
| 消费预算 | 全任务总计 100 点，覆盖模型调用、知识库处理、评测和沙箱等计费操作 |
| 充值与付款 | 新增充值 0 元，实际支付 0 元 |
| 敏感流程 | 真实订单创建、发票申请、对外发送、成员转让、账号注销等流程采集至提交前；后续状态登记为受阻 |
| 测试资源操作 | 在执行阶段限定到登记的测试资源进行创建、修改、试运行及清理；前置费用检查适用于每一步 |
| 采集工具 | ego-browser，全任务复用一个 TaskSpace |
| 显示与截图基线 | 1440 × 900 CSS 像素、100% 页面缩放；无损 PNG 5760 × 3600；长页、内部滚动区与画布通过分段和补图覆盖，每张检查 PNG 像素尺寸 |
| 证据格式 | PNG、可浏览本地图册、CSV 覆盖矩阵及元数据；敏感字段遮盖并登记处理范围 |

本轮新增要求：将 `document/` 的产品说明、操作步骤、导航、FAQ、版本记录与配图一起纳入覆盖发现。

## 三类证据如何合并

1. **源码基线**：页面路由、查询参数、资源类型、Tab、菜单、弹窗、抽屉、条件渲染与权限判断。
2. **文档基线**：按目录逐篇登记中文正文，提取步骤、设置项、分支、前置条件、图片与视频线索，并沿站内链接补全功能关系。
3. **线上事实**：核对当前 SaaS 导航、动态配置、功能开关、工具目录、套餐和角色可达性，扩充线上独有入口。

每条最终采集用例都保留适用的源码位置、文档位置与线上入口。证据有差异时登记版本、实际表现和覆盖影响；线上可见行为决定最终截图内容。

文档配图作为发现与比对线索。交付截图证据记录本次 SaaS 采集的来源与时间。

## 静态入口清单

配套清单：[routes.csv](./routes.csv)。

`projects/app/src/pages` 共 60 个非 API 页面源文件：

| 类型 | 数量 | 处理方式 |
| --- | ---: | --- |
| 租户及公共功能候选入口 | 31 | 逐项核对 SaaS 可达性并展开交互用例 |
| 平台管理入口 | 22 | 21 个 `/admin/*` 及平台工具市场，登记为本次范围外 |
| 跳转与登录回调 | 4 | 检查相应流程的过程状态与落点 |
| Next.js 框架文件 | 3 | 页面壳仅作结构依据，全局错误界面纳入适用的流程用例 |

另有 340 个 API 路由源文件，用于理解请求副作用与状态变化。

| 功能组 | 入口 |
| --- | --- |
| 登录与认证 | `/login`，以及 OAuth、快速登录流程 |
| 聊天与分享 | `/chat`、`/chat/share` |
| 工作台 | `/dashboard/agent`、`/dashboard/skill`、`/dashboard/tool`、`/dashboard/systemTool`、`/dashboard/templateMarket`、`/dashboard/mcpServer` |
| 创建、市场与评测 | `/dashboard/create`、`/dashboard/tool/marketplace`、`/dashboard/evaluation`、`/dashboard/evaluation/create` |
| 应用与技能 | `/app/detail?appId={id}`、`/skill/detail?skillId={id}` |
| 知识库 | `/dataset/list`、`/dataset/detail?datasetId={id}` |
| 账户 | `/account/info`、`team`、`usage`、`bill`、`thirdParty`、`customDomain`、`model`、`apikey`、`inform`、`setting`、`cancel`；简写沿用 `/account/` |
| 套餐与 API 文档 | `/price`、`/apidoc/devapi`、`/apidoc/systemopenapi` |

主要参数覆盖：

- 应用详情：6 类编辑器；`currentTab=appEdit/publish/logs`；工作流系统配置首次展开。
- 聊天：`pane=h/aa/ra/s`；设置 `tab=h/d/l/f`；分享页头部、历史、菜单、工单及鉴权配置。
- 知识库：`collectionCard/dataCard/test/info/import`；其中 `info` 在桌面对应右侧信息区；文件夹与文档实体分别展开。
- 知识库导入：`fileLocal/fileLink/fileCustom/externalFile/apiDataset/reTraining/imageDataset`，结合文档继续细分模板等子流程。
- 团队：`member/org/group/permission/audit`；用量：`detail/dashboard`；账单：`bill/invoice/invoiceHeader`。
- 模型：`active_model/config/channel/channel_log/account_model`；价格：套餐与额度区、月付与年付、购买恢复流程。
- 列表与市场：文件夹、类型、搜索、标签、来源和安装状态等实际可见分支。

## 文档覆盖入口

配套清单：[documents.csv](./documents.csv)、[document-evidence.csv](./document-evidence.csv)、[document-assets.csv](./document-assets.csv)。

当前 `document/content` 有 257 篇中文 MDX 与 257 篇一一对应的英文副本；中文导航 `meta.json` 40 份，英文对应文件 40 份。

静态索引登记 527 条媒体候选引用与 `document/public/imgs` 的 491 个素材文件。其中 513 条引用解析为现有本地文件、9 条为外部引用、5 条需要人工复核；2 个素材文件在本次中文静态引用扫描中未找到引用关系。索引保留重复引用与源文件行号。

| 中文目录 | 篇数 | 覆盖用途 |
| --- | ---: | --- |
| `guide` | 76 | 主要产品流程、功能设置、节点配置、权限与集成 |
| `plugin` | 5 | 团队插件、工具安装与调试、模型相关配置 |
| `openapi` | 5 | API Key、资源 ID 获取、文档内嵌的控制台操作 |
| `faq` | 2 | 异常、恢复、限制及容易遗漏的聊天状态 |
| `self-host` | 168 | 对版本变化和配置关联界面做补漏；逐项标记平台、自部署与历史范围 |
| `toc` | 1 | 总目录与站内功能入口核对 |

`self-host/upgrading` 含 137 篇，其中版本记录 135 篇、时间线与升级说明 2 篇。部署说明和版本记录中的产品界面线索也进入登记；具体功能按当前 SaaS 事实判定适用性。

文档检查规则：

1. 遍历 40 份中文导航和 257 篇正文，保留目录中隐含、导航外以及跨章节链接的线索。
2. 对每篇功能文档登记标题、步骤、设置分支、权限、套餐与外部依赖。
3. 对静态图片引用记录源文件、行号、上下文章节、图片路径和待核对状态；查看图片后提取可见控件与界面差异。
4. 对视频、外链演示和动态 MDX 内容保留人工复核项。文档图片中的多个面板和操作阶段分别映射采集用例。
5. 对 FAQ、商业版条件、历史说明和版本日志逐项判断是否带来新的当前产品状态。
6. 扫描 `document/public/imgs` 的素材索引，结合引用关系发现遗漏线索；历史图片的版本归属保持可追溯。
7. 英文对应文件作为术语或中文描述歧义的补充依据；截图语言采用简体中文。

CSV 中的文档和图片条目属于候选索引；逐篇语义复核与逐图视觉复核分别记录进度。

### 文档已补充的采集用例

以下条目来自正文步骤、参数说明与配图，执行前继续映射当前组件和 SaaS 可达条件。

| 文档证据 | 需要展开的界面状态 | 前提或范围 |
| --- | --- | --- |
| [Agent 专项配置](../../../document/content/guide/build/agentv2/settings.mdx) | 提示词 `@` 选择器、资源标签、已绑定工具/知识库/Skill | 准备可读测试资源 |
| [Agent 调试](../../../document/content/guide/build/agentv2/debug.mdx) | 辅助生成 Tab、模型选择、生成中、配置回填、Plan Card 待处理/进行中/完成/阻塞、运行树展开 | 计费检查；卡片状态依赖真实运行 |
| [模型配置](../../../document/content/guide/build/general/ai_settings.mdx) | JSON Schema、思考强度、思考展示、图片/音频/视频能力配置 | 按线上模型能力展开 |
| [文件输入](../../../document/content/guide/build/general/fileInput.mdx)、[语音输入](../../../document/content/guide/build/general/voiceInput.mdx) | 上传类型与数量、录音中、识别结果、自动发送与朗读设置 | 样例文件、麦克风接管、音频服务与预算 |
| [循环](../../../document/content/guide/build/workflow/nodes/loop_run.mdx)、[并行](../../../document/content/guide/build/workflow/nodes/parallel_run.mdx) | 数组/条件模式、循环终止、每轮详情、交互暂停、并发/重试参数、部分成功 | 最小固定输入、单次运行成本上界 |
| [HTTP](../../../document/content/guide/build/workflow/nodes/http.mdx)、[字段提取](../../../document/content/guide/build/workflow/nodes/content_extract.mdx)、[变量更新](../../../document/content/guide/build/workflow/nodes/variable_update.mdx) | 参数分区、变量提示、响应路径/类型、重复键/必填校验、节点与全局变量入口 | 受控请求目标 |
| [表单](../../../document/content/guide/build/workflow/nodes/form_input.mdx)、[用户选择](../../../document/content/guide/build/workflow/nodes/user-selection.mdx) | 编辑配置、聊天交互卡、必填校验、等待、提交后继续 | 测试工作流 |
| [模板导入](../../../document/content/guide/dataset/template.mdx) | CSV/XLSX 模板、q/a/index/metadata、文件选择、导入确认、格式异常、训练结果 | 作为导入来源内的独立子流程 |
| [网页同步](../../../document/content/guide/dataset/websync.mdx)、[API 文件库](../../../document/content/guide/dataset/third-party/api_dataset.mdx) | 选择器、baseURL/token/basePath、远程文件夹、多选、同步确认 | 受控站点与测试目录 |
| [集合权限](../../../document/content/guide/dataset/collection_permission.mdx) | 首次启用、文件/文件夹协作者、继承冲突、独立态、恢复继承、关闭确认、角色过滤 | 专用知识库；区分团队角色和资源角色 |
| [集合标签](../../../document/content/guide/dataset/collection_tags.mdx) | 批量标签、多标签筛选、无标签、标签与时间过滤配置 | 测试集合 |
| [团队插件](../../../document/content/plugin/team-installation.mdx) | 分类/来源/未安装筛选、详情/版本、安装确认、包解析进度、逐文件失败、更新、名称删除确认、来源徽标 | 团队开关、管理员权限与测试插件 |
| [插件调试](../../../document/content/plugin/system-tool-development.mdx) | 本地调试弹层、生成/刷新链接、连接状态、调试卡和结束操作 | 外部调试进程与功能开关 |
| [Skill 开发](../../../document/content/guide/build/skill/development.mdx)、[版本](../../../document/content/guide/build/skill/version.mdx) | 模板/AI 创建、ZIP 导入、文件菜单、自动保存、终端、工作区导出、发布命名和历史悬停 | 打开详情前核实沙箱费用 |
| [分享链接](../../../document/content/guide/build/publish/link.mdx) | 引用片段/全文/来源、实时状态、过期、QPM、点数上限、身份验证 | 受控回调；初始化也可能发出验证请求 |
| [MCP Server](../../../document/content/guide/build/publish/mcp_server.mdx)、[API 入口](../../../document/content/openapi/intro.mdx) | 身份代理、Owner 专属开关、应用选择、HTTP/SSE 使用方式、API Key 配置 | 资源与成员权限；凭证脱敏 |
| [域名](../../../document/content/guide/workspace/customDomain.mdx)、[企微接入](../../../document/content/guide/build/publish/wecom.mdx) | 套餐限制、域名编辑、DNS 待检测/生效/失效、回调地址选择 | DNS 和企微管理属于外部前提 |
| [邀请链接](../../../document/content/guide/workspace/team/invitation_link.mdx) | 有效期/人数、`/account/team?invitelinkid={id}`、登录回跳、邀请详情、接受/忽略、失效/人数用尽 | 测试身份；实际接受按账号变更边界处理 |
| [评测](../../../document/content/guide/build/evaluation.mdx) | 全局变量和历史记录模板、进度、标准输出/应用输出/评分 | 单条短样本优先，受 100 点预算约束 |
| [引用阅读器](../../../document/content/guide/chat/quoteList.mdx) | 全文/片段、定位高亮、上下条、评分悬浮、导出、标注、“已更新” | 可读引用与角色差异 |
| [聊天 HTML](../../../document/content/guide/chat/html.mdx) | 原生 HTML、代码块源码/预览、图片画廊、图表图例/悬浮、Mermaid、公式、媒体、思考折叠、表格/CSV 导出 | 使用固定测试输出；按实际实现处理独立视图 |
| [4.17.2](../../../document/content/self-host/upgrading/4-17/4172.mdx) | parsed/indexing/indexed、Vector/QA 训练、错误重试、子目录搜索 | 版本与线上任务状态核对 |
| [4.17.1](../../../document/content/self-host/upgrading/4-17/4171.mdx)、[4.17.0](../../../document/content/self-host/upgrading/4-17/4170.mdx) | 登录后名称引导、邀请、公告/企业认证、第三方改密、Token 看板、批量操作 | 按当前账号与版本逐项核验 |

### 已识别的版本差异

- [Skill 集成说明](../../../document/content/guide/build/skill/integration.mdx)限定 Agent 应用；当前 [NodeAgent](../../../projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/nodes/NodeAgent/index.tsx)包含工作流内 Skill 选择及沙箱联动。增加线上核对项。
- [旧 HTML 说明](../../../document/content/guide/chat/htmlRendering.mdx)提到全屏；当前 [IframeHtml](../../../projects/app/src/components/Markdown/components/IframeHtml.tsx)提供源码、预览和新标签页打开。保留两条线索，按 SaaS 实际界面登记结果。
- [4.17.3](../../../document/content/self-host/upgrading/4-17/4173.mdx)标注“进行中”，涉及团队模型/渠道、HTML 和知识库权限；[云版本 FAQ](../../../document/content/guide/version/cloud/faq.mdx)还包含旧版能力说明。这些条目先登记为 `pending_live_verification`。
- 外部平台后台、DNS 服务商、客户端配置和流程示意图登记为前置条件或参考；FastGPT 内部配置、回调与状态提示进入截图范围。

## 截图状态与操作流程

截图状态以真实可见差异定义：页面入口、资源类型、配置分支、角色、套餐或业务进度改变可见内容或可用操作时，建立独立用例。

常见状态为默认、展开、选中、空数据、空搜索结果、填写中、前端校验、上传或提交中、成功、失败、权限受限与套餐受限。每个功能按实际实现列出适用状态。

相同布局仅实体名称、数据文本或列表行发生变化时，建立同类关联；字段取值引起布局或后续操作变化时继续拆分。流式输出采集开始、进行中、完成、停止、恢复及实际可达异常状态。

| 模块 | 重点流程与状态 |
| --- | --- |
| 应用列表与模板 | 空列表、有数据、搜索筛选、文件夹、批量选择、创建类型、模板详情、导入校验、编辑、移动、权限、删除确认与结果 |
| 简单应用与 Agent | 模型和参数、提示词、知识库、工具、Skill、变量、输入设置、辅助生成、资源绑定、运行规划、调试、保存发布和版本恢复 |
| 工作流 | 画布、节点库、38 种源码渲染类型的可达性、节点参数分支、输入输出编辑、连线、条件、循环、表单、HTTP/cURL、代码、校验、节点调试及完整运行详情 |
| 发布与日志 | 分享链接、API、聊天入口、飞书、钉钉、企微、微信、公众号的配置及适用状态；日志过滤、详情、反馈和完整响应 |
| 知识库 | 创建类型和模型、文件夹、7 种导入来源及文档补充子流程、处理进度、失败、标签、分段与索引、检索、同步重训、权限继承与独立态 |
| 工具、MCP 与 Skill | 来源与安装筛选、工具详情、包上传解析、逐文件结果、安装确认、连接配置、schema/cURL、鉴权、调试、文件编辑、运行环境、发布及历史 |
| 评测 | 模型选择、CSV 模板、上传及格式校验、创建、运行中、完成、失败、详情、人工编辑、重试与删除 |
| 聊天 | 应用选择、变量、文件及多模态输入、流式和交互表单、引用、响应详情、反馈、编辑重发、标注、历史、HTML 预览与源码、全屏、图表及图片视图 |
| 团队与账户 | 个人资料、通知、认证方式、团队切换、成员、组织、成员组、资源协作、权限、审计、模型渠道、API Key、第三方变量、域名 |
| 用量、账单与套餐 | 日期和成员筛选、统计与明细、套餐与周期、升级续费、额度、待支付与现有订单、发票记录及提交前界面 |

工作流 38 种渲染类型含内部节点和循环子节点。节点添加菜单按上下文、工具目录和权限显示；最终用例保留这些前置条件。

## 操作边界与预算

执行阶段先核实测试团队身份、角色来源、套餐、可用余额、点数单位和账单延迟，建立消费起点。计费操作串行执行，消费总额包含已完成用量和仍在运行任务的预留上界。

每次计费操作开始前确认剩余预算和单次可能上界。总额限制为 100 点；成本上界或计量口径待确认时登记 `blocked_budget`。以现金、外部服务额度等其他单位计费的操作，需要明确的换算与单独条件后才具备执行前提。

源码已识别的副作用：

| 入口或动作 | 发生的行为 | 执行前提 |
| --- | --- | --- |
| Skill 详情 | 自动启动沙箱 | 套餐、计费口径与可控制成本已确认 |
| 选择知识库本地文件 | 选择阶段即上传 S3 | 使用本次样例文件，核实存储和解析费用 |
| 知识库搜索测试 | 检查点数并记录用量 | 在 100 点总预算内执行 |
| 聊天、工作流调试、训练和评测 | 可能产生模型与服务用量 | 小样本、可控制单次消耗、记录实际用量 |
| 显示支付二维码 | 先创建真实订单 | 登记提交前状态；创建订单后的截图作为受阻项 |
| 开启或关闭集合权限 | 建立或清除集合权限配置 | 限定本次专用知识库，记录继承与独立状态 |
| 创建分享链接、API Key、MCP Server | 增加可调用凭证 | 限定测试资源，截图脱敏，记录清理目标 |
| HTTP/MCP/集成调试 | 可能调用外部系统 | 受控测试目标、费用与外部副作用边界已确认 |
| 分享身份验证 | 初始化可能向配置地址发出请求 | 使用受控回调，入口访问也执行副作用检查 |
| 发布定时执行配置 | 后台开始按计划运行 | 测试资源的自动执行和定时任务保持关闭；运行样例另按预算执行 |
| 验证码与外部消息 | 可能向实际接收者发送内容 | 按用户接管或另行明确授权处理 |
| 发票、成员转让、账号注销 | 产生业务或身份变更 | 当前采集终点为提交前 |

成员身份通过已有测试账号或用户接管准备。访客身份和分享鉴权的真实状态在执行阶段核实。测试资源删除与清理仅作用于已登记资源；清理前先完成相关截图和证据关联。

## 采集顺序与检查

### 已验证的采集设置

每张截图前显式设置 `Emulation.setDeviceMetricsOverride` 为 1440 × 900 CSS 视口、deviceScaleFactor=4，随后通过 `Page.captureScreenshot({ format: "png", fromSurface: true, captureBeyondViewport: false })` 输出 5760 × 3600 无损 PNG。逐张读取 PNG 头验证像素尺寸。早期 clip.scale=2 的方法会触发部分 React 页面重挂载，现已修正；早期截图的状态匹配纳入逐图复核。

截图目录：`/Users/longnv/Downloads/FastGPT-SaaS-UI-20261015`。本地 `session.json` 保存采集设置、浏览器空间和截图元数据。已由用户完成登录并恢复 Agent 控制。当前使用个人 Owner 团队采集，免费套餐额度 100 点；企业团队保留为成员角色差异的只读证据来源。已展开账户、团队、应用编辑、知识库、工作台、聊天和工作流独立状态。实际截图清单以输出目录的 `session.json` 为准，测试资源以 `resources.json` 为准。已执行小样本文本训练、检索、评测、有限模型调用和固定回复工作流；最终导出80行费用记录，精确消耗2.80124点，付款0元，运行预留0点。

### 执行流程

1. **准备覆盖矩阵**：将路由、源码分支、文档步骤及配图合并为候选用例；每个入口和文档线索有适用性结论或待核对标记。
2. **核对 SaaS**：使用一个 ego-browser TaskSpace；优先沿用已有登录。验证码、扫码与浏览器权限提示交由用户完成；复用原 TaskSpace 继续。
3. **准备测试资源**：登记团队、角色、对象 ID 与样例文件；在每个入口前检查副作用和预算。
4. **采集静态与配置状态**：按模块完成默认页、菜单、Tab、弹窗、抽屉、设置与提交前状态，检查文档标注的细节。
5. **采集结果状态**：在预算和操作边界内执行创建、上传、处理、运行、校验、错误与恢复等用例；瞬态提示即时截图，稳定结果等待具体可观察条件。
6. **完成角色差异**：按实际权限补充可见内容、禁用操作和访问受限状态，记录身份与资源权限组合。
7. **补漏与交付**：对源码入口、文档线索和线上新增项逐项对账；检查图片可读性、脱敏、复现路径、丢图和重复映射。

实际长页面采用固定视口分段和补图；内部滚动区、弹窗和画布分别检查。工作流保存画布全貌、节点参数与运行详情。页面缩放、视口、主题和语言写入元数据。

## 交付结构与验收

方案与静态索引集中存放在当前目录。执行阶段的 PNG、图册及结果清单放入单独的本地采集目录，按模块、流程和状态编号组织。

每条采集记录包含：

`case_id, module, route, resource_type, role, permission, prerequisites, source_ref, document_ref, document_media_ref, steps, expected_state, screenshot_path, captured_at, viewport, redaction, consumed_points, status, blocker_reason`

状态至少包含：`planned`、`captured`、`blocked_access`、`blocked_budget`、`blocked_external`、`blocked_action_boundary`、`version_mismatch`、`out_of_scope`。共用截图保留明确关联及理由。

验收规则：

- 全部静态页面源文件都有分类；租户及公共候选入口均完成线上适用性核对。
- 全部中文文档都有复核记录；步骤、配置分支、图片及特殊媒体线索均映射到采集用例或带原因的分类结论。
- 源码独有、文档独有和线上独有功能均进入同一覆盖矩阵。
- 每个范围内采集用例有可读的截图证据，或已由用户明确接受其受阻例外。
- 受阻项保留在总体覆盖分母中；分别呈现已采集、受阻、待采集和范围外数量。
- 100 点预算及敏感操作边界适用于整个任务，分批运行累计计算。

## TODO

### 2026-10-16 归档检查点

- 交付目录：`/Users/longnv/Downloads/FastGPT-SaaS-UI-20261015`；入口为 `index.html`，并包含 `captures.csv`、`coverage.csv`、`session.json`、`resources.json`、原始 PNG 与 fixtures。
- 累计899张5760 × 3600无损PNG，880个不同像素文件。重复、过渡、加载、替代及局部滚动状态均保留实际分类；每张有视觉复核记录，早期复现字段的缺失保留 `partial_historical`。
- 60个路由、257篇中文文档、1,846个章节、527处媒体引用和491份素材已登记。正文与本地素材已复核；外链媒体和运行依赖分别保留分类。章节线索与截图为多对多关系，章节数量直接用于线索对账。当前151条章节线索为部分状态已采集，1条等待真实工具citeLinks链接卡运行，其余按已采集、参考、范围外及明确受阻分类。
- 最终费用证据为 `ACCT-039` 与 `fixtures/UI-CAPTURE-20261015-usage-final.csv`：80行精确合计2.80124点，付款0元，预留0点。界面逐行四舍五入合计2.8014点，差额0.00016点来自显示精度。
- 补拍覆盖包括：真实流式生成、达到输出上限、手动停止、生成中刷新、隐藏中间AI输出、变量排序及可见度、日志变量CSV导出、继承冲突与恢复、图片上传和查看器、已发布工具文件输入及运行日志、会话标题保存、提示词列表缩进和测试资源清理。
- 原图尺寸、文件存在性、哈希、重复与替代关联、CSV引用及脱敏规则均校验；图册在ego-browser中验证搜索、新增原图加载与替代截图跳转。采集脚本局部测试通过，产品代码保持原状。
- 登记的测试应用、目录、工具、知识库、评测、MCP服务、部门与群组已从UI删除；API Key已删除，10条邀请链接和插件调试通道已撤销，3条分享已删除。`resources.json`无普通pending项目。
- 存储清理边界：2条临时PDF上传依赖源码规定的3小时TTL；父资源删除关联的文件、集合和索引由服务端异步清理。UI删除已验证，物理回收待服务端独立验证。
- 仍保留第二测试身份、完整角色变体、Skill/虚拟机套餐、外部平台与回调、模型自主运行轨迹及特殊恢复场景等覆盖缺口。普通Agent模型配置的执行成本上界、受控HTTP成功目标等前提尚缺。支付、发票、对外发送、转让和注销维持提交前边界。
- 全部测试资源清理后，重新执行依赖资源的用例需要使用fixtures重建。截图、CSV和文档保留复原所需的历史证据。

- [x] 确认用途、终端语言、租户和角色覆盖范围。
- [x] 确认专用测试资源、100点预算、0元充值付款和敏感操作边界。
- [x] 盘点60个页面源文件与主要交互分支。
- [x] 纳入document目录，建立逐篇中文正文和静态媒体线索索引。
- [x] 完成中文正文与本地素材复核，保留外部媒体及独立运行缺口。
- [x] 核实SaaS V4.17.3、个人Owner团队、免费套餐及点数计量。
- [x] 完成当前身份和执行条件下的模块截图、可执行补漏及测试资源清理。
- [x] 交付图册、覆盖矩阵、原图和精确费用记录。
- [ ] 补齐清单中受第二身份、套餐、外部服务、成本上界及特殊运行条件限制的状态；这些前提仍影响全范围验收。
