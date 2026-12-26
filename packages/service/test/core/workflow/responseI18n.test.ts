import { describe, expect, it } from 'vitest';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { createApiI18n } from '@fastgpt/service/common/i18n/request';
import type { NodeHttpResponse } from '@fastgpt/service/types/http';
import {
  translateWorkflowNodeResponses,
  translateWorkflowSseData,
  translateWorkflowSseRaw
} from '@fastgpt/service/core/workflow/responseI18n';

const withI18n = createApiI18n(generatedLoaders);
const depthKey = 'common:api_error.workflow_depth_limit';

const withLocale = async <T>(
  locale: 'zh-CN' | 'en',
  callback: (res: NodeHttpResponse) => T
): Promise<T> => {
  const res = {} as NodeHttpResponse;
  return withI18n(
    {
      req: { headers: { cookie: `NEXT_LOCALE=${locale}` } } as any,
      res
    },
    () => callback(res)
  );
};

describe('workflow response i18n translation', () => {
  it('translates node error fields recursively without mutating stored responses', async () => {
    const zhCommon = (await generatedLoaders['zh-CN'].common()).default as Record<string, string>;
    const zhDepth = zhCommon['api_error.workflow_depth_limit'];

    await withLocale('zh-CN', (res) => {
      const original = [
        {
          id: 'root',
          nodeId: 'root',
          errorText: depthKey,
          error: { system_error_text: depthKey },
          textOutput: 'plain output',
          childrenResponses: [
            {
              id: 'child',
              nodeId: 'child',
              errorText: depthKey,
              error: { detail: depthKey, code: 'E_DEPTH' }
            }
          ],
          pluginDetail: [{ id: 'legacy', nodeId: 'legacy', errorText: depthKey }]
        }
      ];

      const translated = translateWorkflowNodeResponses(original, res);
      expect(translated).toEqual([
        expect.objectContaining({
          errorText: zhDepth,
          error: { system_error_text: zhDepth },
          textOutput: 'plain output',
          childrenResponses: [
            expect.objectContaining({
              errorText: zhDepth,
              error: { detail: zhDepth, code: 'E_DEPTH' }
            })
          ],
          pluginDetail: [expect.objectContaining({ errorText: zhDepth })]
        })
      ]);
      expect(original[0].errorText).toBe(depthKey);
      expect(original[0].error.system_error_text).toBe(depthKey);
    });
  });

  it('returns plain and unknown error strings unchanged', async () => {
    await withLocale('en', (res) => {
      const translated = translateWorkflowNodeResponses(
        [
          { id: 'plain', errorText: 'Run workflow failed' },
          { id: 'unknown', errorText: 'common:not_a_registered_key' }
        ],
        res
      );
      expect(translated.map((item) => item.errorText)).toEqual([
        'Run workflow failed',
        'common:not_a_registered_key'
      ]);
    });
  });

  it('translates flowNodeResponse and flowResponses SSE payloads only', async () => {
    const zhCommon = (await generatedLoaders['zh-CN'].common()).default as Record<string, string>;
    const zhDepth = zhCommon['api_error.workflow_depth_limit'];
    const nodeData = JSON.stringify({ id: 'node', errorText: depthKey });
    const flowData = JSON.stringify([{ id: 'node', errorText: depthKey }]);

    await withLocale('zh-CN', (res) => {
      expect(
        JSON.parse(
          translateWorkflowSseData({
            event: SseResponseEventEnum.flowNodeResponse,
            data: nodeData,
            res
          })
        ).errorText
      ).toBe(zhDepth);
      expect(
        JSON.parse(
          translateWorkflowSseData({
            event: SseResponseEventEnum.flowResponses,
            data: flowData,
            res
          })
        )[0].errorText
      ).toBe(zhDepth);
      expect(
        translateWorkflowSseData({
          event: SseResponseEventEnum.answer,
          data: `answer ${depthKey}`,
          res
        })
      ).toBe(`answer ${depthKey}`);
      expect(
        translateWorkflowSseData({
          event: SseResponseEventEnum.flowNodeResponse,
          data: '{invalid json',
          res
        })
      ).toBe('{invalid json');
    });
  });

  it('translates legacy raw SSE frames while keeping other frames intact', async () => {
    const zhCommon = (await generatedLoaders['zh-CN'].common()).default as Record<string, string>;
    const zhDepth = zhCommon['api_error.workflow_depth_limit'];
    const raw = `event: flowNodeResponse\r\ndata: ${JSON.stringify({
      id: 'node',
      errorText: depthKey
    })}\r\n\r\nevent: done\ndata: [DONE]\n\n`;

    await withLocale('zh-CN', (res) => {
      const translated = translateWorkflowSseRaw({ raw, res });
      expect(translated).toContain(zhDepth);
      expect(translated).not.toContain(depthKey);
      expect(translated).toContain('event: done\ndata: [DONE]\n\n');
    });
  });
});
