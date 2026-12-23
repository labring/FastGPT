# FastGPT 工作流系统架构文档

## 概述

FastGPT 工作流系统是一个基于 Node.js/TypeScript 的可视化工作流引擎，支持拖拽式节点编排、实时执行、并发控制和交互式调试。系统采用队列式执行架构，通过有向图模型实现复杂的业务逻辑编排。

## 核心架构

### 1. 校验与执行的依赖方向

箭头表示代码依赖。各端直接使用共享模块，服务端不加载画布组件，运行队列不调用发布校验。

```mermaid
flowchart TD
  Web[画布与编辑会话] --> App[应用共享模板补全]
  API[新建与发布 API] --> App
  Web --> Editor[workflow-core 编辑器增量诊断]
  Editor --> Rules[workflow-core 节点与资源规则]
  Web --> Core[workflow-core 发布检查]
  Core --> Rules
  App --> Core
  AI[Pro AI 候选交付] --> Core
  CLI[CLI 发布与预检] --> Core
  Rules --> Global[global 文档操作、引用、出口和强连通分量]
  Core --> Global
  Queue[服务端运行队列] --> Plan[运行计划]
  Plan --> Global
```

- [应用层](../../../../projects/app/src/global/core/workflow/)负责模板补全，向核心模块传入模型目录、资源状态等环境事实。发布接口重新校验请求，资源授权、版本写入及线上指针切换由服务端负责。
- [工作流核心](../../../../packages/workflow-core/src/validation/index.ts)负责[快照投影](../../../../packages/workflow-core/src/validation/document.ts)、文档校验和最终交付检查。[编辑器](../../../../packages/workflow-core/src/editor/runtime.ts)在这里装配，复用节点、模型和资源规则。`global` 不依赖 `workflow-core`。AI 中间稿、草稿保存、正式发布和存量执行的边界见[保存、发布与存量执行](./runtime.md#保存发布与存量执行)。
- [共享出口规则](../../../../packages/global/common/workflow/routes.ts)只依赖节点和连线声明。[发布检查](../../../../packages/workflow-core/src/validation/cycles.ts)扫描全部分支，[运行计划](../../../../packages/service/core/workflow/dispatch/schedule/plan.ts)按本次入口和实际激活信号处理。

### 2. 执行引擎核心 (dispatch/index.ts)

#### 核心类：WorkflowQueue（dispatch/queue.ts）

根图、容器子图、交互恢复和单步调试均由同一个 `WorkflowQueue.run` 派发。详见[工作流运行调度](./runtime.md)。

1. 根据当前层入口和控制边编译运行计划，识别循环及其轮次边界，提前拦截可证明必经的死循环。
2. 首次运行注入入口信号，续跑恢复已保存的信号和轮次。
3. 由 `WorkflowSchedule` 统一判断汇合、跳过、失败、回连与最终输出，队列按并发上限调用节点。
4. 所有在途任务收敛后，返回结果、保存交互断点或报告缺失依赖。

### 3. 节点系统

#### 节点类型枚举 (FlowNodeTypeEnum)

```typescript
enum FlowNodeTypeEnum {
  // 基础节点
  workflowStart: 'workflowStart',      // 工作流开始
  chatNode: 'chatNode',                // AI对话
  answerNode: 'answerNode',            // 回答节点
  
  // 数据集相关
  datasetSearchNode: 'datasetSearchNode',    // 数据集搜索
  datasetConcatNode: 'datasetConcatNode',    // 数据集拼接
  
  // 控制流节点
  ifElseNode: 'ifElseNode',            // 条件判断
  loop: 'loop',                        // 循环
  loopStart: 'loopStart',              // 循环开始
  loopEnd: 'loopEnd',                  // 循环结束
  
  // 交互节点
  userSelect: 'userSelect',            // 用户选择
  formInput: 'formInput',              // 表单输入
  
  // 工具节点
  httpRequest468: 'httpRequest468',    // HTTP请求
  code: 'code',                        // 代码执行
  readFiles: 'readFiles',              // 文件读取
  variableUpdate: 'variableUpdate',    // 变量更新
  
  // AI相关
  classifyQuestion: 'classifyQuestion', // 问题分类
  contentExtract: 'contentExtract',     // 内容提取
  agent: 'tools',                      // 智能体
  queryExtension: 'cfr',               // 查询扩展
  
  // 插件系统
  pluginModule: 'pluginModule',        // 插件模块
  appModule: 'appModule',              // 应用模块
  tool: 'tool',                        // 工具调用
  
  // 系统节点
  systemConfig: 'userGuide',           // 系统配置
  globalVariable: 'globalVariable',    // 全局变量
  comment: 'comment'                   // 注释节点
}
```

#### 节点调度映射 (callbackMap)

每个节点类型都有对应的调度函数：

```typescript
export const callbackMap: Record<FlowNodeTypeEnum, Function> = {
  [FlowNodeTypeEnum.workflowStart]: dispatchWorkflowStart,
  [FlowNodeTypeEnum.chatNode]: dispatchChatCompletion,
  [FlowNodeTypeEnum.datasetSearchNode]: dispatchDatasetSearch,
  [FlowNodeTypeEnum.httpRequest468]: dispatchHttp468Request,
  [FlowNodeTypeEnum.ifElseNode]: dispatchIfElse,
  [FlowNodeTypeEnum.agent]: dispatchRunTools,
  // ... 更多节点调度函数
};
```

### 4. 数据流系统

#### 输入输出类型 (WorkflowIOValueTypeEnum)

```typescript
enum WorkflowIOValueTypeEnum {
  string: 'string',
  number: 'number', 
  boolean: 'boolean',
  object: 'object',
  arrayString: 'arrayString',
  arrayNumber: 'arrayNumber',
  arrayBoolean: 'arrayBoolean',
  arrayObject: 'arrayObject',
  chatHistory: 'chatHistory',          // 聊天历史
  datasetQuote: 'datasetQuote',        // 数据集引用
  dynamic: 'dynamic',                  // 动态类型
  any: 'any'
}
```

#### 变量系统

- **系统变量**: userId, appId, chatId, cTime等
- **用户变量**: 通过variables参数传入的全局变量
- **节点变量**: 节点间传递的引用变量
- **动态变量**: 支持{{$variable}}语法引用

#### 变量更新与旧图导入

[变量更新节点](../../../../packages/global/core/workflow/template/system/variableUpdate/type.ts)按 `updateList` 的行顺序写回，下一行引用立即读到新值。手填行使用 `renderType: "input"`。普通字符串允许留空，省略 `value`、手填值为 `null` 或删空均写入 `""`。数字用 `numberOperator: "clear"` 写入 `null`，数组用 `arrayMode: "clear"` 写入 `[]`。后两种操作省略 `value`。数字等号留空和引用缺少来源仍报未填写。

导入时在 JSON 顶层提供源系统的 `sourceVersion`，或将 `{ sourceVersion: '4.14.6' }` 作为 [migrateWorkflowToCurrent 或 migrateWorkflowForEditor](../../../../packages/global/common/workflow/migration.ts) 的第二个参数。[旧图转换](../../../../packages/global/core/workflow/migration/legacy/variableUpdate.ts)按实际声明或输出类型处理赋值。4.14.6 按元组首项识别来源，4.15.0 按 `renderType` 识别。缺少版本或版本未经确认时，只执行通用 V2 迁移。它会为来源明确的旧字符串赋值补齐缺失的模式，保留已有模式和空赋值。未知变量先核实并补齐声明再导入。源版本不写入草稿，无需批量更新数据库。

滚动升级时先更新所有执行实例，再发布使用数字清空的工作流。旧执行器无法识别新运算符，回滚前应先恢复兼容的工作流版本。`pro` 沿用主仓执行逻辑，无独立格式变更。

### 5. 状态管理

- [运行节点](../../../../packages/global/core/workflow/runtime/type.ts)保存本次执行使用的输入和输出。[运行边](../../../../packages/global/core/workflow/type/edge.ts)供画布展示，不能单凭边状态推断交互恢复位置。
- [信号调度](../../../../packages/service/core/workflow/dispatch/schedule/signals.ts)以作用域和轮次为边界。激活、跳过和失败都算到达，具体判定见[一次汇合](./runtime.md#一次汇合)。
- [调度游标](../../../../packages/global/core/workflow/checkpoint/type.ts)记录恢复所需的控制状态。旧 DAG 断点缺少游标时提示重新运行。

### 6. API接口设计

#### 主要API端点

1. **工作流调试**: `/api/core/workflow/debug`
   - POST方法，支持工作流测试和调试
   - 返回详细的执行结果和状态信息

2. **聊天完成**: `/api/v1/chat/completions`
   - OpenAI兼容的聊天API
   - 集成工作流执行引擎

3. **优化代码**: `/api/core/workflow/optimizeCode`
   - 工作流代码优化功能

#### 请求与响应

[调度返回值](../../../../packages/service/core/workflow/dispatch/type.ts)分别提供节点摘要、调度错误、客户端交互卡和服务端挂起状态。聊天和调试入口负责协议转换。交互卡不携带调度状态，详见[交互恢复](./interactive.md)。

## 核心特性

### 1. 并发控制
- 支持最大并发节点数限制
- 队列式调度避免资源竞争
- 节点级执行状态管理

### 2. 错误处理
- 节点级错误捕获
- catchError配置控制错误传播
- 未捕获的失败阻断依赖它的汇合，独立分支可继续执行

### 3. 交互式执行
- 支持用户交互节点（userSelect, formInput）
- 工作流暂停和恢复
- 交互状态持久化

### 4. 调试支持
- Debug模式提供详细执行信息
- 节点执行状态可视化
- 变量值追踪和检查

### 5. 扩展性
- 插件系统支持自定义节点
- 模块化架构便于扩展
- 工具集成（HTTP, 代码执行等）

## 开发指南

### 添加新节点类型

1. 在 `FlowNodeTypeEnum` 中添加新类型
2. 在 `callbackMap` 中注册调度函数
3. 在 `dispatch/` 目录下实现节点逻辑
4. 在 `template/system/` 中定义节点模板

### 自定义工具集成

1. 实现工具调度函数
2. 定义工具输入输出类型
3. 注册到callbackMap
4. 添加前端配置界面

### 调试和测试

1. 使用 `/api/core/workflow/debug` 进行测试
2. 启用debug模式查看详细执行信息
3. 检查节点执行状态和数据流
4. 将返回的 `debugCheckpoint` 随后续单步请求回传，保留当前轮次和未消费信号

## 性能优化

1. **并发控制**: 合理设置maxConcurrency避免资源过载
2. **缓存机制**: 利用节点输出缓存减少重复计算
3. **流式响应**: 支持SSE实时返回执行状态
4. **资源管理**: 及时清理临时数据和状态

---

## 前端架构设计

### 1. 编辑与发布

[画布适配](../../../../projects/app/src/web/core/workflow/editor/codec.ts)负责载入和序列化。[发布前检查](../../../../projects/app/src/web/core/workflow/check/check.ts)使用共享文档诊断，补充当前环境的资源状态并定位问题节点。[保存会话](../../../../projects/app/src/web/core/workflow/editor/session/workflowPersistence.ts)按会话、请求和内容版本隔离异步结果。

### 2. 状态管理

[编辑器装配](../../../../projects/app/src/pageComponents/app/detail/WorkflowComponents/context/index.tsx)按以下顺序嵌套。

1. ReactFlowProvider 提供画布渲染环境。
2. WorkflowSessionProvider 管理编辑器生命周期、保存和校验状态。
3. WorkflowCanvasProvider 负责节点与连线的渲染及交互。
4. WorkflowDebugProvider 管理单步调试和恢复。

### 3. ReactFlow集成

#### 节点类型映射 (Flow/index.tsx)

```typescript
const nodeTypes: Record<FlowNodeTypeEnum, React.ComponentType> = {
  [FlowNodeTypeEnum.workflowStart]: NodeWorkflowStart,
  [FlowNodeTypeEnum.chatNode]: NodeSimple,
  [FlowNodeTypeEnum.datasetSearchNode]: NodeSimple,
  [FlowNodeTypeEnum.httpRequest468]: NodeHttp,
  [FlowNodeTypeEnum.ifElseNode]: NodeIfElse,
  [FlowNodeTypeEnum.agent]: NodeAgent,
  [FlowNodeTypeEnum.code]: NodeCode,
  [FlowNodeTypeEnum.loop]: NodeLoop,
  [FlowNodeTypeEnum.userSelect]: NodeUserSelect,
  [FlowNodeTypeEnum.formInput]: NodeFormInput,
  // ... 40+ 种节点类型
};
```

#### 工作流核心功能

- **拖拽编排**: 基于ReactFlow的可视化节点编辑
- **实时连接**: 节点间的动态连接和断开
- **缩放控制**: 支持画布缩放和平移
- **选择操作**: 多选、批量操作支持
- **辅助线**: 节点对齐和位置吸附

### 4. 节点组件系统

#### 节点渲染架构

```
nodes/
├── NodeSimple.tsx                    # 通用简单节点
├── NodeWorkflowStart.tsx            # 工作流开始节点
├── NodeAgent.tsx                    # AI智能体节点
├── NodeHttp/                        # HTTP请求节点
├── NodeCode/                        # 代码执行节点
├── Loop/                            # 循环节点组
├── NodeFormInput/                   # 表单输入节点
├── NodePluginIO/                    # 插件IO节点
├── NodeToolParams/                  # 工具参数节点
└── render/                          # 渲染组件库
    ├── NodeCard.tsx                 # 节点卡片容器
    ├── RenderInput/                 # 输入渲染器
    ├── RenderOutput/                # 输出渲染器
    └── templates/                   # 输入模板组件
```

#### 动态输入系统

```typescript
// 支持多种输入类型
const inputTemplates = {
  reference: ReferenceTemplate,      // 引用其他节点
  input: TextInput,                  // 文本输入
  textarea: TextareaInput,           // 多行文本
  selectApp: AppSelector,            // 应用选择器
  selectDataset: DatasetSelector,    // 数据集选择
  settingLLMModel: LLMModelConfig,   // AI模型配置
  // ... 更多模板类型
};
```

### 5. 调试和测试系统

#### 调试功能

[单步调试](../../../../projects/app/src/pageComponents/app/detail/WorkflowComponents/debug/workflowDebugSession.tsx)按[调试 API 契约](../../../../packages/global/openapi/core/workflow/api.ts)回传服务端签发的 `debugCheckpoint`。节点详情可实时查看，循环对外输出遵循[轮次规则](./runtime.md#循环与输出)。

#### 聊天测试

```typescript
// ChatTest组件提供实时工作流测试
<ChatTest 
  isOpen={isOpenTest}
  nodes={workflowTestData?.nodes}
  edges={workflowTestData?.edges}
  onClose={onCloseTest}
  chatId={chatId}
/>
```

### 6. API集成层

[工作流调试请求](../../../../projects/app/src/web/core/workflow/api.ts)使用现有的客户端请求超时。调度器本身不设置整轮超时。发布使用[版本接口](../../../../packages/global/openapi/core/app/version/index.ts)，草稿保存和正式发布共用请求结构。

### 7. 交互逻辑设计

#### 键盘快捷键 (hooks/useKeyboard.tsx)

```typescript
const keyboardShortcuts = {
  'Ctrl+Z': undo,                    // 撤销
  'Ctrl+Y': redo,                   // 重做
  'Ctrl+S': saveWorkflow,           // 保存工作流
  'Delete': deleteSelectedNodes,    // 删除选中节点
  'Escape': cancelCurrentOperation, // 取消当前操作
};
```

#### 节点操作

- **拖拽创建**: 从模板拖拽创建节点
- **连线操作**: 节点间的连接管理
- **批量操作**: 多选节点的批量编辑
- **右键菜单**: 上下文操作菜单
- **搜索定位**: 节点搜索和快速定位

#### 版本控制

```typescript
// 快照系统
interface WorkflowSnapshotsType {
  nodes: Node[];
  edges: Edge[];
  chatConfig: AppChatConfigType;
  title: string;
  isSaved?: boolean;
}
```

- **自动快照**: 节点变更时自动保存快照
- **版本历史**: 支持多版本切换
- **云端同步**: 与服务端版本同步
- **协作支持**: 团队协作版本管理

### 8. 性能优化策略

#### 渲染优化

```typescript
// 动态加载节点组件
const nodeTypes: Record<FlowNodeTypeEnum, any> = {
  [FlowNodeTypeEnum.workflowStart]: dynamic(() => import('./nodes/NodeWorkflowStart')),
  [FlowNodeTypeEnum.httpRequest468]: dynamic(() => import('./nodes/NodeHttp')),
  // ... 按需加载
};
```

- **懒加载**: 节点组件按需动态加载
- **虚拟化**: 大型工作流的虚拟渲染
- **防抖操作**: 频繁操作的性能优化
- **缓存策略**: 模板和数据的缓存机制

#### 状态优化

- **Context分割**: 避免不必要的重渲染
- **useMemo/useCallback**: 优化计算和函数创建
- **选择器模式**: 精确订阅状态变化
- **批量更新**: 合并多个状态更新

### 9. 扩展性设计

#### 插件系统

```typescript
// 节点模板扩展
interface NodeTemplateListItemType {
  id: string;
  flowNodeType: FlowNodeTypeEnum;
  templateType: string;
  avatar?: string;
  name: string;
  intro?: string;
  isTool?: boolean;
  pluginId?: string;
}
```

- **自定义节点**: 支持第三方节点开发
- **模板市场**: 节点模板的共享和分发
- **插件生态**: 丰富的节点插件生态
- **开放API**: 标准化的节点开发接口

#### 主题定制

- **节点样式**: 可定制的节点外观
- **连线样式**: 自定义连线类型和颜色
- **布局配置**: 多种布局算法支持
- **国际化**: 多语言界面支持
