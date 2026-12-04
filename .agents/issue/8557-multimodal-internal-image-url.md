# Issue #8557：不强制 Base64 时聊天上传图片无法被识别

## 现象

- AgentV1 对话中上传图片，模型（自建视觉模型，如 Ollama 部署的 Qwen 视觉模型）无法识别图片内容。
- 开启知识库图片理解模型后，图片理解/图片向量请求报 400。
- 将系统配置 `multipleDataToBase64`（强制 Base64）打开后恢复正常。

## 根因

多模态消息构造链路为 `chats2GPTMessages`（`packages/global/core/chat/adapt.ts`）→
`loadRequestMessages`（`packages/service/core/ai/llm/utils.ts`）。

该链路的既有不变量是"FastGPT 内部文件必须由服务端内联，远程外链按
`multipleDataToBase64` 开关决定是否内联"，但内联判定只有 `url.startsWith('/')`：

1. 聊天上传的文件在 Workflow File Context 登记后拿到的是**本实例签发的绝对下载短链**
   （`createS3DownloadAccessUrl`，公开域名或 `site.publicUrl` 拼接）。它不满足
   `startsWith('/')`，在开关关闭时被当作普通外链直接透传给模型供应商；
2. 模型供应商（内网 Ollama、无法回源 FastGPT 域名的网关等）拉取不到该 URL，
   图片输入丢失或直接报 400；
3. 知识库图片链路 `normalizeImageToBase64`
   （`packages/service/core/dataset/search/utils.ts`）在开关关闭时同样原样返回
   FastGPT 自签发的图片短链，触发同样的 400。

服务端始终能读取自己签发的短链，因此这类 URL 是否内联不应依赖全局开关；
`multipleDataToBase64` 的语义应保持为"远程外链是否强制内联"。

## 修复

内联判定收敛为：本地相对路径、**本实例签名的下载短链**（`resolveS3DownloadAliasFromUrl`
命中，含相对与已配置公开域名两种形态）一律服务端转 base64；其余远程 URL 维持原开关语义。

- `packages/service/core/ai/llm/utils.ts`：`shouldLoadMediaAsBase64` 增加内部短链判定，
  覆盖 image/audio/video 用户输入与文本内媒体链接提取；
- `packages/service/core/dataset/search/utils.ts`：`normalizeImageToBase64` 增加同样判定，
  覆盖知识库图片理解（caption）与图片向量召回的 query 图片。

跨实例或外部域名的绝对 URL 仍按外链处理（`resolveS3DownloadAliasFromUrl` 只命中
本实例配置的端点，不做归属猜测）。

## 自测

- `packages/service/test/core/ai/llm/utils.test.ts`：开关关闭 + 配置 `site.publicUrl` 时，
  本实例短链图片必须内联为 data URI（回退修复代码后该用例失败）；
- `packages/service/test/core/ai/llm/utils.test.ts`：相对短链（未配置公开域名）经
  验签直读存储内联，不再依赖 HTTP 自取与公开回路；
- `packages/service/test/core/ai/llm/utils.test.ts`：开关关闭时超出内联预算的绝对短链
  回退透传、相对短链显式报错（回应 PR #8700 AI Review 的两条必须修复）；
- `packages/service/test/core/ai/llm/utils.test.ts`：同一判定共用的音频链路补充
  "本实例签名音频短链在开关关闭时也由服务端内联"用例，防止判定只对图片生效；
- `packages/service/test/core/dataset/search/utils.test.ts`：同语义覆盖
  `normalizeImageToBase64`；
- `packages/service/test/common/s3/accessLink/selfRead.test.ts`：直读入口单测——
  桶 `getFileMetadata/getFileStream` 调用（保留存储键历史兼容回退）、元数据超限
  与实际字节超限统一类型化、绝对短链回退透传、相对短链/强制开关显式失败、
  停滞流按 `timeoutMs` 中止并释放；
- 相关面回归：`test/core/ai/llm`、`test/core/dataset/search`、`test/common/s3/accessLink`
  全部通过。

## 边界与非目标

- 本实例短链的内联改为"验签（`verifyS3DownloadAccess`）+ 直读存储"（新增
  `packages/service/common/s3/accessLink/downloadAlias/selfRead.ts`），不再经 HTTP 自取：
  相对短链（未配置公开域名）与 loopback/私网 `site.publicUrl` 的部署均可正常内联，
  消除了 SSRF 自取拦截导致的部署边界。
- 直读经桶封装 `getFileMetadata/getFileStream`（`withStorageKeyFallback`），签发记录
  为规范键、对象以历史键实际存储时仍可读取，不做裸 `client` 调用。
- 内联预算：图片 10 MiB（`DEFAULT_IMAGE_DOWNLOAD_MAX_SIZE`），音视频取
  `serviceAxiosMaxContentLength` 共享上限。元数据预检与实际字节超限统一抛
  `SelfAliasInlineBudgetExceededError`；开关关闭时，超出预算的合法**绝对**短链
  回退保留原 URL 透传（恢复大附件既有行为）；相对短链超预算无法透传，显式报错；
  强制开关开启时维持现状（超限即失败）。
- 直读带媒体读取时限（图片 180s，对齐原 `getImageBuffer` 总时限；音视频 10s，
  对齐原 `loadUrlAsBase64Data`），停滞的存储流按时限中止并释放。
- `normalizeDatasetIndexImageToModelInput`（知识库图片向量索引构建）保持既有设计：
  批量写入时开关关闭仍签发 2 小时下载短链，避免整库图片全量 base64 造成请求体膨胀；
  其 URL 归属与鉴权约束见 `.agents/design/api/s3-object-key-authorization.md`。本次只
  收口"搜索入口查询图片"（`normalizeImageToBase64`）与"会话多模态消息"两条链路。
- 跨实例/外部域名的绝对 URL 不做归属猜测，维持外链语义，由 `multipleDataToBase64`
  或域名白名单控制。

## 审查记录

- PR #8700 官方 AI Review 第二轮（针对直读方案）提出历史对象键兼容、流式超限
  类型化、读取超时三项，均已在 `selfRead.ts` 收敛并补充单测；相对短链直读与
  绝对短链超限回退两项前序意见确认修复。
- 已按 `.agents/skills/system/pr-review/SKILL.md` 完成只读推前预审，结论 pass；
  rg 查重确认两处修复复用 `resolveS3DownloadAliasFromUrl` 单一判定源，调用方
  `imageCaption.ts` / `embeddingRecall.ts` / `dataIndex.ts` 无遗漏，pro 无同步义务。
