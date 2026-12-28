# AI 对话节点的知识库引用设置

在「AI 对话 → 知识库引用」打开[引用提示词配置](../../../../projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/RenderInput/templates/SettingQuotePrompt.tsx)。新节点使用 ModalV2，旧节点沿用原弹窗。新节点固定使用 `User` 角色、标准引用内容和标准提示词。作者只配置下面三项。

| 设置 | 默认值 | 发给模型的内容 |
| --- | --- | --- |
| 回复语言 | 与问题语言相同 | 下拉可选「与问题语言相同」「中文」「英文」「其他」。`replyLanguage` 直接保存「与问题相同的语言」「中文」「英文」或用户填写的语言名称，按原文插入提示词 |
| 引用角标 | 开启 | 开启时使用原有追溯规则。关闭时去掉规则和示例，并要求模型省略角标 |
| 补充规则 | 空，可选 | 有内容时放在通用规则之后、引用资料之前。纯文本按原文插入，去除首尾空白，不展开变量 |

例如，选择英文，关闭角标，填写「先给出结论，再分点说明。」并确认。再次打开时保留这三项选择。接入知识库后，本轮 `User` 消息的[固定提示词](../../../../packages/global/core/ai/prompt/AIChat.ts)含有「使用英文回答。」和这条补充规则。知识库内容仍在 `<Cites>` 内，用户问题仍在 `</system-reminder>` 后。未接入知识库时保持问题原样。问题和引用均为空时不插入固定提示词，保留纯附件请求和空输入检查。

[调度](../../../../packages/service/core/workflow/dispatch/ai/chat/dispatchChatCompletion.ts)同时遵守调用方的 `retainDatasetCite`。任一处关闭角标，流式和非流式响应都会过滤平台引用标记，例如 `[0123456789abcdef01234567](CITE)`。节点开关不影响知识库检索和音视频片段嵌入。调用方设置 `retainDatasetCite: false` 时同时过滤角标和音视频引用标签。悬停或聚焦角标旁的问号可查看来源示意图。开启时能否生成有效角标取决于模型。

## 保存与兼容

[节点模板](../../../../packages/global/core/workflow/template/system/aiChat/index.ts)用一个隐藏输入 `aiChatQuoteSettings` 保存配置。由[共享 Schema](../../../../packages/global/core/workflow/template/system/aiChat/type.ts)约束回复语言、布尔开关和可选文本。确认一次写入，撤销一次还原，关闭丢弃草稿。

~~~json
{
  "replyLanguage": "英文",
  "showCite": false,
  "additionalRules": "先给出结论，再分点说明。"
}
~~~

- 自定义语言名称去除首尾空白后须为 1 至 64 个字符，不含换行和尖括号。
- 引用设置按整个节点切换。存在 `aiChatQuoteRole`、`quoteTemplate`、`quotePrompt` 中任一旧输入时，按旧节点处理，空值仍算已有字段。旧节点可继续编辑已保存的内容模板和提示词。新旧弹窗均不提供「选择模板」。
- 旧弹窗顶部显示「该配置已弃用，点击切换新配置模式」。点击后，编辑器一次移除全部旧引用输入，写入新版默认配置并直接打开新版弹窗。取消只丢弃切换后的未确认编辑。撤销这次切换可恢复原配置。
- [旧节点执行](../../../../packages/service/core/workflow/dispatch/ai/chat/datasetCite.ts)保留自定义模板、工作流变量、同义词映射和角色。提示词含 `{{question}}` 时仍使用 `User`。旧节点专用定义和分支用 `@deprecated` 标注，创建新节点时跳过弃用输入。
- [简易应用](../../../../projects/app/src/pageComponents/app/detail/Edit/SimpleApp/utils.ts)沿用默认设置，无新增控件。编辑其他配置后，原引用输入随工作流保存，内部暂存字段不进入模板导出。

无需迁移存量数据。先更新执行端再开放新配置。旧执行端不识别 `aiChatQuoteSettings`，回滚后新节点会按旧版默认 `User` 模板运行，固定语言、补充规则及关闭角标的设置不生效。旧编辑器重新保存前应保留原工作流版本，以免补回旧字段。

## 验收

- 在画布新建节点，确认仅有三项新设置。检查关闭、确认、撤销、保存后刷新，以及窄屏下的可见性。
- 选择「其他」，空白时无法确认。填写「葡萄牙语（巴西）」并确认，再次打开时应回显。切换到中文后关闭，再次打开仍保留自定义语言。
- 使用固定语言和含 `{{quote}}` 的补充规则，检查最终模型消息中规则按字面量保留。关闭角标后，检查普通回答和分片响应中的标准引用标记都被过滤。
- 恢复旧 `System` 节点，确认只有顶部一条弃用提示。未点击时，保存并复制后角色、内容和提示词保持一致。
- 点击提示后检查新版三项默认值。取消后重新打开仍为新版，撤销一次恢复旧版。再次切换并保存，刷新后仅保留新版引用设置。
