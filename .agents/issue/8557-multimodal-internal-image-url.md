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
- `packages/service/test/core/ai/llm/utils.test.ts`：同一判定共用的音频链路补充
  "本实例签名音频短链在开关关闭时也由服务端内联"用例，防止判定只对图片生效；
- `packages/service/test/core/dataset/search/utils.test.ts`：同语义覆盖
  `normalizeImageToBase64`；
- 相关面回归：`test/core/ai/llm`、`test/core/dataset/search`、`test/common/s3/accessLink`
  全部通过。

## 边界与非目标

- 内部短链的服务端自取受安全 axios SSRF 拦截约束（`packages/service/common/api/axios.ts`
  与 `packages/global/common/system/network.ts`）：loopback 恒拦截；私网地址仅当管理员
  开启 `security.checkInternalIp` 时拦截（默认 false）。因此：
  - `site.publicUrl` 指向 loopback 的部署，内联失败按既有语义显式报 "Cannot load image"，
    强制 Base64 开关开启时命中同一失败；
  - `site.publicUrl` 为私网地址且开启 `checkInternalIp` 的部署，若供应商与 FastGPT 同内网
    且支持远程拉图（如 vLLM/sglang），行为从"透传给供应商回源"变为聊天链路显式报错；
    知识库两条链路按图片粒度降级，不受影响。该组合属部署配置边缘，后续可复用既有
    `trustedOrigin` 通道（沙箱预览代理同款模式，`packages/service/common/file/image/utils.ts`）
    对本实例配置 origin 放行，是否需要由维护者确认。
- `normalizeDatasetIndexImageToModelInput`（知识库图片向量索引构建）保持既有设计：
  批量写入时开关关闭仍签发 2 小时下载短链，避免整库图片全量 base64 造成请求体膨胀；
  其 URL 归属与鉴权约束见 `.agents/design/api/s3-object-key-authorization.md`。本次只
  收口"搜索入口查询图片"（`normalizeImageToBase64`）与"会话多模态消息"两条链路。
- 跨实例/外部域名的绝对 URL 不做归属猜测，维持外链语义，由 `multipleDataToBase64`
  或域名白名单控制。

## 审查记录

- 已按 `.agents/skills/system/pr-review/SKILL.md` 完成只读推前预审，结论 pass；
  rg 查重确认两处修复复用 `resolveS3DownloadAliasFromUrl` 单一判定源，调用方
  `imageCaption.ts` / `embeddingRecall.ts` / `dataIndex.ts` 无遗漏，pro 无同步义务。
