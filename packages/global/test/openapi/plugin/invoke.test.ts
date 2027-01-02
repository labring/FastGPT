import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '../../../common/zod/enum';
import { ChatFileTypeEnum } from '../../../core/chat/constants';
import { openAPIDocument } from '../../../openapi/provider/devapi';
import { openAPITagGroups } from '../../../openapi/path';
import { DevApiTagsMap } from '../../../openapi/tag';
import { DatasetSearchResultSchema } from '../../../core/dataset/search/type';
import {
  InvokeChatCompletionToolChoiceSchema,
  InvokeDatasetSearchBodySchema,
  InvokeFileUploadResponseSchema
} from '../../../openapi/plugin/invoke';

describe('reverse invoke OpenAPI contracts', () => {
  it('groups plugin and sandbox reverse invoke APIs under the dedicated section', () => {
    expect(openAPITagGroups).toContainEqual({
      name: '通用-反向调用',
      tags: [DevApiTagsMap.reverseInvokePlugin, DevApiTagsMap.reverseInvokeSandbox]
    });

    expect(openAPIDocument.paths?.['/invoke/fileUpload']?.post?.tags).toEqual([
      DevApiTagsMap.reverseInvokePlugin
    ]);
    expect(openAPIDocument.paths?.['/invoke/userInfo']?.post?.tags).toEqual([
      DevApiTagsMap.reverseInvokePlugin
    ]);
    expect(openAPIDocument.paths?.['/invoke/dataset/search']?.post?.tags).toEqual([
      DevApiTagsMap.reverseInvokePlugin
    ]);
    expect(openAPIDocument.paths?.['/core/ai/sandbox/keepalive']?.post?.tags).toEqual([
      DevApiTagsMap.reverseInvokeSandbox
    ]);
    expect(openAPIDocument.paths?.['/core/ai/sandbox/verifyTicket']?.get?.tags).toEqual([
      DevApiTagsMap.reverseInvokeSandbox
    ]);
    expect(openAPIDocument.paths?.['/core/ai/sandbox/upload']?.post?.tags).toEqual([
      DevApiTagsMap.sandbox
    ]);
  });

  it('documents invoke authorization and multipart file upload fields', () => {
    const fileUpload = openAPIDocument.paths?.['/invoke/fileUpload']?.post;
    const userInfo = openAPIDocument.paths?.['/invoke/userInfo']?.post;
    const fileUploadBody = fileUpload?.requestBody;
    const uploadSchema =
      fileUploadBody && !('$ref' in fileUploadBody)
        ? fileUploadBody.content?.['multipart/form-data']?.schema
        : undefined;

    expect(fileUpload?.parameters).toContainEqual(
      expect.objectContaining({ name: 'authorization', in: 'header', required: true })
    );
    expect(userInfo?.parameters).toContainEqual(
      expect.objectContaining({ name: 'authorization', in: 'header', required: true })
    );
    expect(uploadSchema).toEqual(
      expect.objectContaining({
        type: 'object',
        required: expect.arrayContaining(['file']),
        properties: expect.objectContaining({
          file: expect.objectContaining({ format: 'binary' }),
          fileName: expect.objectContaining({ type: 'string' })
        })
      })
    );
  });

  it('documents and validates invoke dataset search request and response contracts', () => {
    const datasetSearch = openAPIDocument.paths?.['/invoke/dataset/search']?.post;
    expect(datasetSearch?.parameters).toContainEqual(
      expect.objectContaining({ name: 'authorization', in: 'header', required: true })
    );

    const parsed = InvokeDatasetSearchBodySchema.parse({
      scope: { datasetIds: ['507f1f77bcf86cd799439011'] },
      query: { text: '  FastGPT  ' }
    });
    expect(parsed).toEqual({
      scope: { datasetIds: ['507f1f77bcf86cd799439011'] },
      query: { text: 'FastGPT' },
      retrieval: { mode: 'embedding', embeddingWeight: 0.5 },
      queryExtension: { enabled: false },
      result: { topk: 20, similarity: 0 }
    });
    expect(parsed.rerank).toBeUndefined();

    expect(
      InvokeDatasetSearchBodySchema.parse({
        scope: { datasetIds: ['507f1f77bcf86cd799439011'] },
        query: { text: 'FastGPT' },
        rerank: { enabled: false }
      }).rerank
    ).toEqual({ enabled: false });

    // Phase 1 intentionally rejects imageKeys in invoke dataset search
    expect(
      InvokeDatasetSearchBodySchema.safeParse({
        scope: { datasetIds: ['507f1f77bcf86cd799439011'] },
        query: { text: 'FastGPT', imageKeys: ['temp/team/img.png'] }
      }).success
    ).toBe(false);

    // Phase 1 aligns query.text max length (10000) and null-character rejection with DatasetSearchParamsSchema
    expect(
      InvokeDatasetSearchBodySchema.safeParse({
        scope: { datasetIds: ['507f1f77bcf86cd799439011'] },
        query: { text: 'a'.repeat(10001) }
      }).success
    ).toBe(false);
    expect(
      InvokeDatasetSearchBodySchema.safeParse({
        scope: { datasetIds: ['507f1f77bcf86cd799439011'] },
        query: { text: 'FastGPT\0plugin' }
      }).success
    ).toBe(false);

    expect(
      DatasetSearchResultSchema.parse({
        list: [],
        meta: {
          durationMs: 12,
          searchMode: 'embedding',
          maxTokens: 5000,
          similarity: 0,
          usingSimilarityFilter: true,
          usingReRank: false
        }
      })
    ).toEqual({
      list: [],
      meta: {
        durationMs: 12,
        searchMode: 'embedding',
        maxTokens: 5000,
        similarity: 0,
        usingSimilarityFilter: true,
        usingReRank: false
      }
    });

    expect(
      DatasetSearchResultSchema.parse({
        list: [],
        meta: {
          durationMs: 12,
          searchMode: 'embedding',
          similarity: 0,
          usingSimilarityFilter: true,
          usingReRank: false
        }
      }).meta.maxTokens
    ).toBeUndefined();

    expect(
      DatasetSearchResultSchema.parse({
        list: [],
        meta: {
          durationMs: 12,
          searchMode: 'futureSearchMode',
          similarity: 0,
          usingSimilarityFilter: true,
          usingReRank: false
        }
      }).meta.searchMode
    ).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('degrades unknown invoke file upload type to ChatFileTypeEnum.unknown and keeps tool_choice strict', () => {
    const validUpload = InvokeFileUploadResponseSchema.parse({
      url: 'https://fastgpt.example.com/api/system/file/d/alias-abc',
      key: 'chat/app/507f1f77bcf86cd799439011/u1/c1/doc.pdf',
      filename: 'doc.pdf',
      contentType: 'application/pdf',
      type: ChatFileTypeEnum.document
    });
    expect(validUpload.type).toBe(ChatFileTypeEnum.document);

    const unknownUpload = InvokeFileUploadResponseSchema.parse({
      url: 'https://fastgpt.example.com/api/system/file/d/alias-abc',
      key: 'chat/app/507f1f77bcf86cd799439011/u1/c1/model.glb',
      filename: 'model.glb',
      type: 'future_3d_asset'
    });
    expect(unknownUpload.type).toBe(ChatFileTypeEnum.unknown);

    expect(InvokeChatCompletionToolChoiceSchema.parse('auto')).toBe('auto');
    expect(InvokeChatCompletionToolChoiceSchema.parse('none')).toBe('none');
    expect(InvokeChatCompletionToolChoiceSchema.parse('required')).toBe('required');
    expect(
      InvokeChatCompletionToolChoiceSchema.parse({
        type: 'function',
        function: { name: 'search_docs' }
      })
    ).toEqual({
      type: 'function',
      function: { name: 'search_docs' }
    });
    expect(InvokeChatCompletionToolChoiceSchema.safeParse('invalid_choice').success).toBe(false);
    expect(InvokeChatCompletionToolChoiceSchema.safeParse(UNKNOWN_ENUM_VALUE).success).toBe(false);
  });
});
