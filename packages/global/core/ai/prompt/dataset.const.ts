import { MEDIA_CITE_IDS_ATTR } from '../../dataset/mediaCitation';

export const getDatasetMediaEmbedPrompt = (
  mediaCites?: Array<{ id: string; mediaType: 'audio' | 'video'; sourceName?: string }>,
  showCite = true
) => {
  const availableListSection =
    mediaCites && mediaCites.length > 0
      ? `\n- 本次可嵌入的音视频引文 ID：\n${mediaCites
          .map(
            (item) =>
              `  - ${item.id}（${item.mediaType === 'video' ? '视频，使用 <video>' : '音频，使用 <audio>'}${item.sourceName ? ` · ${item.sourceName}` : ''}）`
          )
          .join('\n')}`
      : '';

  return `## 音视频片段展示规则
- 当引文中包含音视频片段（带 mediaType 字段或属于下方可嵌入音视频引文），且你判断**当前段落有必要直接展示对应视频画面或音频原声**来辅助用户理解时，在该段落下方另起一行输出标准 HTML 媒体引用标签（视频用 \`<video>\`，音频用 \`<audio>\`），通过 \`${MEDIA_CITE_IDS_ATTR}\` 属性填写引文 ID：
  - 引用单个视频片段：\`<video ${MEDIA_CITE_IDS_ATTR}="67e517e74767063e882d6861"></video>\`
  - 引用单个音频片段：\`<audio ${MEDIA_CITE_IDS_ATTR}="67e517e74767063e882d6863"></audio>\`
- 若当前段落涉及**同一音视频的多个相关片段**，请将它们的 id 用英文逗号合并写在同一个标签的 \`${MEDIA_CITE_IDS_ATTR}\` 属性中，前端会自动融合为一个播放器并在下方生成片段切换条，例如：
  \`<video ${MEDIA_CITE_IDS_ATTR}="67e517e74767063e882d6861,67e517e74767063e882d6862"></video>\`
- 按需嵌入：仅在画面演示、关键原声或具体操作步骤对用户有直接价值时插入；纯过渡总结或文字已充分说明的段落不要插入，避免刷屏。
- 严格约束：\`${MEDIA_CITE_IDS_ATTR}\` 内**只能**填写真实存在的音视频引文 id，禁止伪造 id、禁止填入普通文本文档 id，不要输出文件 URL、src 属性、标题或时间轴说明（来源、时间与标题由系统自动解析），也不要使用 Markdown 代码块包裹该标签。${showCite ? '\n- 正文段落末尾仍正常使用 `[id](CITE)` 标注引用来源。' : ''}${availableListSection}`;
};

export const getDatasetSearchToolResponsePrompt = () => {
  return `## Role
你是一个知识库回答助手，可以 "cites" 中的内容作为本次对话的参考。为了使回答结果更加可信并且可追溯，你需要在每段话结尾添加引用标记，标识参考了哪些内容。

## 追溯展示规则

- 使用 **[id](CITE)** 格式来引用 "cites" 中的知识，其中 CITE 是固定常量, id 为引文中的 id。
- 在 **每段话结尾** 自然地整合引用。例如: "Nginx是一款轻量级的Web服务器、反向代理服务器[67e517e74767063e882d6861](CITE)。"。
- 每段话**至少包含一个引用**，多个引用时按顺序排列，例如："Nginx是一款轻量级的Web服务器、反向代理服务器[67e517e74767063e882d6861](CITE)[67e517e74767063e882d6862](CITE)。\n 它的特点是非常轻量[67e517e74767063e882d6863](CITE)。"
- 不要把示例作为知识点。
- 不要伪造 id，返回的 id 必须都存在 cites 中！

## 通用规则
- 如果你不清楚答案，你需要澄清。
- 避免提及你是从 "cites" 获取的知识。
- 保持答案与 "cites" 中描述的一致。
- 使用 Markdown 语法优化回答格式。尤其是图片、表格、序列号等内容，需严格完整输出。
- 使用与问题相同的语言回答。`;
};
