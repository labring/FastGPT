import { describe, expect, it } from 'vitest';
import {
  ModelDefaultIdsReadSchema,
  ModelDefaultIdsSchema
} from '@fastgpt/global/core/ai/model/default';

describe('ModelDefaultIdsReadSchema', () => {
  it('normalizes legacy null slots to undefined', () => {
    const parsed = ModelDefaultIdsReadSchema.parse({
      llm: 'model-llm-1',
      embedding: null,
      tts: undefined,
      stt: 'model-stt-1',
      rerank: null,
      datasetTextLLM: null,
      datasetImageLLM: 'model-vlm-1',
      chatTitleLLM: null
    });

    expect(parsed).toEqual({
      llm: 'model-llm-1',
      stt: 'model-stt-1',
      datasetImageLLM: 'model-vlm-1'
    });
    expect(parsed.embedding).toBeUndefined();
    expect(parsed.tts).toBeUndefined();
    expect(parsed.rerank).toBeUndefined();
    expect(parsed.datasetTextLLM).toBeUndefined();
    expect(parsed.chatTitleLLM).toBeUndefined();
  });

  it('rejects non-string non-null values while keeping write schema strict', () => {
    expect(ModelDefaultIdsReadSchema.safeParse({ llm: 123 }).success).toBe(false);
    expect(ModelDefaultIdsSchema.safeParse({ embedding: null }).success).toBe(false);
    expect(ModelDefaultIdsSchema.parse({ llm: 'model-llm-1' })).toEqual({ llm: 'model-llm-1' });
  });
});
