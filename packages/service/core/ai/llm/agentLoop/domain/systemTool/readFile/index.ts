import type { ChatCompletionTool } from '@fastgpt/global/core/ai/llm/type';
import z from 'zod';

export const READ_FILES_TOOL_NAME = 'read_files';

export const ReadFilesToolParamsSchema = z.object({
  urls: z.array(z.string())
});

export const createReadFilesTool = ({
  maxFileAmount
}: {
  maxFileAmount: number;
}): ChatCompletionTool => ({
  type: 'function',
  function: {
    name: READ_FILES_TOOL_NAME,
    description:
      'Extract text content from document files (PDF, DOCX, XLSX, PPTX, TXT, CSV, MD, HTML) at absolute HTTP(S) URLs. Use only for document URLs whose content is not yet in the conversation (for <file> entries, only those with <type>document</type>); never use for image, audio, video, or unknown files—understand attached media directly or use another suitable tool.',
    parameters: {
      type: 'object',
      properties: {
        urls: {
          type: 'array',
          maxItems: maxFileAmount,
          items: {
            type: 'string'
          },
          description: 'Absolute HTTP(S) URLs of document files to extract text from'
        }
      },
      required: ['urls']
    }
  }
});

export const isReadFilesToolName = (toolName: string) => toolName === READ_FILES_TOOL_NAME;
