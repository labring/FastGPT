import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '../../../common/zod/enum';
import { openAPIDocument } from '../../../openapi/provider/devapi';
import { openAPITagGroups } from '../../../openapi/path';
import { DevApiTagsMap } from '../../../openapi/tag';
import { DatasetSearchResultSchema } from '../../../core/dataset/search/type';
import { InvokeDatasetSearchBodySchema } from '../../../openapi/plugin/invoke';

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
      rerank: { enabled: false },
      queryExtension: { enabled: false },
      result: { topk: 20, similarity: 0 }
    });

    // Phase 1 intentionally rejects imageKeys in invoke dataset search
    expect(
      InvokeDatasetSearchBodySchema.safeParse({
        scope: { datasetIds: ['507f1f77bcf86cd799439011'] },
        query: { text: 'FastGPT', imageKeys: ['temp/team/img.png'] }
      }).success
    ).toBe(false);

    // Phase 1 aligns query.text max length (10000) with DatasetSearchParamsSchema
    expect(
      InvokeDatasetSearchBodySchema.safeParse({
        scope: { datasetIds: ['507f1f77bcf86cd799439011'] },
        query: { text: 'a'.repeat(10001) }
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
});
