import { type ExportChatType } from '@/types/chat';
import { type ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { useCallback } from 'react';
import { fileDownload } from '@/web/common/file/utils';

export const useChatBox = () => {
  const onExportChat = useCallback(
    ({ type, history }: { type: ExportChatType; history: ChatItemMiniType[] }) => {
      const map: Record<ExportChatType, () => void> = {
        md: () => {
          fileDownload({
            text: history
              .map((item) => {
                const result = `Role: ${item.obj}\n`;
                const content = item.value.map((item) => {
                  if (item.text) {
                    return item.text?.content;
                  } else if ('file' in item && item.file) {
                    return `
![${item.file?.name}](${item.file?.url})
`;
                  } else if ('tools' in item && item.tools) {
                    return `
\`\`\`Tool
${JSON.stringify(item.tools, null, 2)}
\`\`\`
`;
                  } else if ('tool' in item && item.tool) {
                    return `
\`\`\`Tool
${JSON.stringify(item.tool, null, 2)}
\`\`\`
`;
                  }
                });

                return result + content;
              })
              .join('\n\n-------\n\n'),
            type: 'text/markdown',
            filename: 'chat.md'
          });
        }
      };

      map[type]();
    },
    []
  );

  return {
    onExportChat
  };
};
