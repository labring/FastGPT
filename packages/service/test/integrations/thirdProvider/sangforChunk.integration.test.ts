import { describe, expect, it } from 'vitest';
import { chunkByIultmzh } from '@fastgpt/service/thirdProvider/sangfor/chunk';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';

// 逗号分隔的待测端点，例如同时覆盖旧 JSON 端点与 NDJSON 流式端点；未设置时跳过整套用例。
const chunkUrls = (process.env.SANGFOR_CHUNK_INTEGRATION_URLS ?? '')
  .split(',')
  .map((url) => url.trim())
  .filter(Boolean);
const chunkKey = process.env.SANGFOR_CHUNK_INTEGRATION_KEY?.trim() || undefined;

const sampleMarkdown = [
  '# 智能分块集成测试',
  '',
  '第一段：FastGPT 通过外部智能分块服务把文本转换成知识库分块。',
  '',
  '第二段：服务端同时提供旧版 JSON 端点与新版 NDJSON 流式端点。'
].join('\n');

describe.skipIf(chunkUrls.length === 0)(
  'sangfor chunk service integration (set SANGFOR_CHUNK_INTEGRATION_URLS to enable)',
  () => {
    describe.each(chunkUrls)('%s', (url) => {
      it('chunks markdown via the real service', async () => {
        const chunks = await chunkByIultmzh({
          text: sampleMarkdown,
          url,
          key: chunkKey,
          chunkSize: 512,
          timeoutMs: 60_000
        });

        expect(chunks.length).toBeGreaterThan(0);
        const joined = chunks.map((item) => item.q).join('\n');
        expect(joined).toContain('智能分块集成测试');
        expect(joined).toContain('新版 NDJSON 流式端点');
        for (const item of chunks) {
          expect(item.q.trim().length).toBeGreaterThan(0);
          expect(item.a).toBe('');
          expect(item.indexes).toEqual([]);
        }
      }, 60_000);

      it('sends a large markdown body in multiple request slices and receives every chunk', async () => {
        const paragraph = '这是一段用于验证分片请求体的测试文本，包含中文和 ASCII tokens。\n\n';
        const text = paragraph.repeat(3000);

        const chunks = await chunkByIultmzh({
          text,
          url,
          key: chunkKey,
          chunkSize: 512,
          timeoutMs: 120_000
        });

        expect(chunks.length).toBeGreaterThan(1);
        for (const item of chunks) {
          expect(item.q.trim().length).toBeGreaterThan(0);
        }
      }, 120_000);

      it('maps server validation errors to externalChunkFailed', async () => {
        await expect(
          chunkByIultmzh({
            text: sampleMarkdown,
            url,
            key: chunkKey,
            chunkSize: 0,
            timeoutMs: 30_000
          })
        ).rejects.toBe(DatasetErrEnum.externalChunkFailed);
      }, 30_000);
    });
  }
);
