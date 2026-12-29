# 外部知识库联合检索与引用回源

第三方知识库作为只读的 `externalDataset` 接入搜索测试、应用、工作流和开放检索 API。文档、分块和索引由上游维护。FastGPT 保存连接配置、权限和引用定位信息，使用现有检索流程完成召回、重排和计费。

## 仓库分工

| 仓库 | 负责范围 |
| --- | --- |
| `FastGPT` | 管理员安装和排序、建库配置、只读限制、联合检索、引用鉴权和阅读器 |
| `fastgpt-pro` | 管理端手动同步和五个标签写入入口复用主仓只读判断 |
| `fastgpt-plugin` | 事件契约、插件运行时、SDK 与 CLI |
| `fastgpt-official-plugins` | Dify、RAGFlow、MaxKB 和自定义 HTTP 四个独立包及平台兼容逻辑 |

管理员可从市场或本地安装插件并启停、拖拽排序。排序由服务端统一保存，记录管理员审计。停用和卸载时提示关联知识库数量。团队按配置顺序选择可用插件，已有知识库保留原绑定，插件不可用时明确提示。

`secretSchema` 描述连接字段。密钥加密保存，编辑时返回掩码。`listDatasets` 可用时必须选定 `remoteDatasetId`，连接改变后重新选择。知识库复用目录和访问权限，写入口在鉴权后检查只读类型，不创建本地集合、索引、同步任务或标签。

## FastGPT 内部分层

- `packages/global/core` 和 `packages/global/openapi` 定义浏览器可用的共享类型、纯函数和读写契约。建库接口在 `openapi/core/dataset/external/api.ts`，回源接口在 `openapi/core/chat/record/api.ts`。不在这些契约里加载插件客户端或保存目标指纹。
- App 和 Marketplace 的 Web 代码通过各自的 HTTP 客户端使用共享契约。建库表单、重排提示、帮助链接和原文打开方式归 Web，页面不从 API 路由导入类型，应用之间不互引源码。
- API 入口完成鉴权和参数校验。App 的 `src/service` 根据授权和历史消息还原可访问的引用。`packages/service/core/chat/responseProjection.ts` 统一裁剪历史、流式和插件响应。内部指纹只在服务端参与目标校验。
- `packages/service/core/dataset/externalDataset` 中，`service.ts` 负责只读检查与关联计数，`plugins.ts` 处理配置、连接和排序，`source.ts` 负责分组回源与原文读取。它们通过 DAL 仓储访问数据。检索和回源共用 `runtime.ts` 的激活状态校验和调用上下文，经 `thirdProvider/fastgptPlugin` 调用插件。

## 插件契约

`supportedEvents` 根据 provider 实现生成。除 `search` 外的事件均可省略。完整示例见 [插件开发指南](../../../../document/content/plugin/external-dataset.mdx)。

| 事件 | 插件服务 POST 路径 | 约定 |
| --- | --- | --- |
| `search` | `/external-dataset/search` | 必填。返回 `chunks[]`，内容非空，有真实分数时再提供 `score` |
| `validate` | `/external-dataset/validate` | 测试连接和凭据 |
| `listDatasets` | `/external-dataset/list-datasets` | 分页返回远端知识库列表 |
| `getChunks` | `/external-dataset/get-chunks` | 单次读取同一知识库的 1～100 条引用。逐项返回标识和 `ok`、`not_found` 或 `error` |
| `getDocument` | `/external-dataset/get-document` | 按文档 ID 读取 `chunks`、`text` 或 `url`，可用命中位置定位，分块支持分页 |

## 联合检索

1. `packages/service/core/dataset/search/externalDataset.ts` 在调用模型前检查插件、配置和输入能力。`query` 为必填文本，只发送 `inputSchema` 声明的可选字段。应用里的本地标签过滤仅用于原生库。开放接口显式指定外部 `filter` 时，拒绝不支持的过滤条件或本地集合 ID。
2. `search/defaultRecall/index.ts` 并行召回原生和外部知识库。原生库按检索模型分组，外部库逐库调用插件。多源文本检索要求可用且有权限的重排模型。省略配置时按入口解析默认模型，显式关闭、模型不可用或重排失败时返回错误。单库跳过重排且插件支持时可透传相似度阈值。
3. 结果融合、去重和过滤后，指定 `topk` 时按数量截取，否则含外部库的请求执行严格 token 预算，首条超限也要截断。实际模型调用沿用现有用量记录。校验失败不发起额外模型调用。
4. 外部搜索结果通过 `externalSource` 表示来源。`documentId`、`chunkId`、`sourceUrl`、`pluginName` 和 `capabilities` 均按需返回。原生结果省略整个对象。`metadata` 保留上游检索元数据，不承载协议字段。

## 从检索结果到历史引用

- 插件返回的 `id` 对应 `externalSource.chunkId`。有分块 ID 且实现 `getChunks` 才能读分块，有文档 ID 且实现 `getDocument` 才能预览。单条结果用 `false` 收窄能力，`true` 不能补齐 ID 或事件。
- 对话外部引用不保存检索正文或任意插件元数据。服务端保留 `externalTargetFingerprint`，根据插件、来源、远端库和非密钥配置校验目标。公开响应剔除指纹。改绑后旧引用不可访问新目标。
- `getExternalQuoteChunks` 只接收本条消息的引用 ID 和鉴权上下文。服务端从历史 `quoteList` 恢复定位信息，不接受 `retrievalResults` 作为授权依据。关闭全文时仅允许实际展示的引用，全文模式的引用列表可以包含未在答案中标出的命中。
- 前端先去重，再以 100 条为上限分批。悬浮只查一条。服务端按知识库分组，最多同时处理 4 组，组内按 `(documentId?, chunkId)` 去重。按标识匹配返回值，顺序变化不影响正文。缺项、重复、冲突和调用失败逐项处理，保留其他组和批次的成功项。
- `getExternalQuoteSource` 只读取已引用文档。阅读器分页显示并定位命中分块。若存在文档预览，优先打开预览。只有链接时可直接打开。预览返回的新链接优先于检索链接。
- `showCite` 控制引用访问，`showFullText` 控制文档预览，`canDownloadSource` 进一步控制原始链接。浏览器直接打开有效的 HTTP(S) 地址，可使用临时签名。没有链接则隐藏入口，文件内容不经过 FastGPT。

## 厂商兼容与回退

| 平台 | 适配范围和回退条件 |
| --- | --- |
| Dify | 传入查询文本。首屏预览从 `/download` 获取链接，HTTP 404/405 再试 `/upload-file`。仅读取 JSON 或重定向地址，拿不到链接仍展示分段 |
| RAGFlow | 使用 `question`、`dataset_ids` 和第一页。单块端点仅在 HTTP 404/405 或明确路由错误时按 ID 查列表，严格匹配目标。`ModelNotFound`、鉴权失败和超时不回退 |
| MaxKB | v1 用原始令牌，v2/v3 管理接口用 Bearer，v3 `chat-` 仅检索。管理接口明确拒绝 POST 时才重试 PUT。业务错误正文包含 `405` 不重试 |
| 自定义 HTTP | 同一 `baseUrl` 下用 `GET /datasets` 校验并列库，`POST /datasets/{datasetId}/search` 检索，`POST /datasets/{datasetId}/chunks` 批量读取，`GET /datasets/{datasetId}/documents/{documentId}` 预览 |

前三家在插件内以最多 4 路并发适配单块接口。自定义 HTTP 使用原生批量路由，未发布的单地址试验配置需要改为上述四条路由。

## 联调与升级

- 构建使用 `@fastgpt-plugin/sdk-client` 和 `@fastgpt-plugin/sdk-factory` 的 `1.3.0-alpha.5`，CLI 使用 `0.2.3-alpha.4`。四个业务插件保持 `1.0.0`。
- 先部署匹配协议的插件服务，更新主仓与配套 Pro，准备对应版本的四个插件包。所有读取知识库列表的节点都识别新类型后再启用建库。回滚至旧版前先隔离新类型记录，避免旧枚举校验影响整页列表。
- 联调覆盖单库、多外部库、原生与外部混选、重排失败、预算截断和只读限制。验证 0、1、100、101 条边界，检查乱序、跨批失败、改绑、分享权限、分页和链接缺失。使用真实平台验证正常路径，以可控响应验证路由兼容与业务错误反例。
