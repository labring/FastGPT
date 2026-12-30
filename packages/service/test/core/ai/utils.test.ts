import { describe, expect, it } from 'vitest';
import {
  createDatasetCiteStreamFilter,
  parseJsonArgs,
  parseLLMStreamResponse,
  computedMaxToken,
  computedTemperature,
  parseReasoningContent
} from '@fastgpt/service/core/ai/utils';
import type { CompletionFinishReason } from '@fastgpt/global/core/ai/llm/type';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';

describe('streaming citation candidates', () => {
  it('releases ordinary bracketed text as soon as it cannot be a citation', () => {
    const stream = createDatasetCiteStreamFilter();
    const frames = ['请看【', '使用说明', '】', '。[docs]', '(https://example.com)'];
    expect(frames.map((text) => stream.feed({ text, retainDatasetCite: false }))).toEqual([
      '请看',
      '【使用说明',
      '】',
      '。[docs]',
      '(https://example.com)'
    ]);
  });

  it.each([
    '[ext-01234567-0123456789abcdef](CITE)',
    '【ext-abcdef01-1111222233334444】(quote)',
    '[6f9619ff-8b86-d011-b42d-00cf4fc964ff](CITE)',
    '[a1b2c3d4e5f67890](QUOTE)',
    '[507f1f77bcf86cd799439011](CITE)',
    '[507f1f77bcf86cd799439011](https://example.com/a/long/source)',
    '[507f1f77bcf86cd799439011](doc[id])',
    '[id](CITE)'
  ])('keeps %s hidden at every split', (marker) => {
    const stream = createDatasetCiteStreamFilter();
    for (const text of marker) {
      expect(stream.feed({ text, retainDatasetCite: false })).toBe('');
    }
    expect(stream.feed({ text: 'end', isStreamEnd: true, retainDatasetCite: false })).toBe('end');
  });
});

const mockModel = (maxResponse: number, maxTemperature?: number) =>
  ({
    modelId: '507f1f77bcf86cd799439031',
    provider: 'test',
    model: 'test-llm',
    name: 'test-llm',
    type: ModelTypeEnum.llm,
    scope: ModelScopeEnum.system,
    isActive: true,
    config: {
      maxContext: 8192,
      maxResponse,
      quoteMaxToken: 4096,
      maxTemperature
    }
  }) satisfies LLMModelDataType;

describe('computedMaxToken', () => {
  it('should return undefined when maxToken is undefined', () => {
    expect(computedMaxToken({ maxToken: undefined, model: mockModel(4096) })).toBeUndefined();
  });

  it('should cap maxToken to model.maxResponse', () => {
    expect(computedMaxToken({ maxToken: 8000, model: mockModel(4096) })).toBe(4096);
  });

  it('should return maxToken when within model.maxResponse', () => {
    expect(computedMaxToken({ maxToken: 1000, model: mockModel(4096) })).toBe(1000);
  });

  it('should enforce minimum of 1 by default', () => {
    expect(computedMaxToken({ maxToken: 0, model: mockModel(4096) })).toBe(1);
  });

  it('should enforce custom min value', () => {
    expect(computedMaxToken({ maxToken: 5, model: mockModel(4096), min: 10 })).toBe(10);
  });

  it('should use maxToken when it exceeds min', () => {
    expect(computedMaxToken({ maxToken: 100, model: mockModel(4096), min: 10 })).toBe(100);
  });
});

describe('computedTemperature', () => {
  it('should return undefined when model has no maxTemperature', () => {
    expect(computedTemperature({ model: mockModel(4096), temperature: 5 })).toBeUndefined();
  });

  it('should scale temperature proportionally', () => {
    // maxTemperature=2, temperature=5 => 2*(5/10)=1.0
    expect(computedTemperature({ model: mockModel(4096, 2), temperature: 5 })).toBe(1.0);
  });

  it('should return maxTemperature when temperature=10', () => {
    expect(computedTemperature({ model: mockModel(4096, 2), temperature: 10 })).toBe(2.0);
  });

  it('should enforce minimum of 0.01', () => {
    expect(computedTemperature({ model: mockModel(4096, 2), temperature: 0 })).toBe(0.01);
  });

  it('should round to 2 decimal places', () => {
    // maxTemperature=1, temperature=3 => 1*(3/10)=0.30
    expect(computedTemperature({ model: mockModel(4096, 1), temperature: 3 })).toBe(0.3);
  });
});

describe('parseReasoningContent', () => {
  it('should return empty reasoning and full text when no think tag', () => {
    expect(parseReasoningContent('hello world')).toEqual(['', 'hello world']);
  });

  it('should extract think content and remaining answer', () => {
    expect(parseReasoningContent('<think>reasoning</think>answer')).toEqual([
      'reasoning',
      'answer'
    ]);
  });

  it('should trim whitespace from think content', () => {
    expect(parseReasoningContent('<think>  reasoning  </think>answer')).toEqual([
      'reasoning',
      'answer'
    ]);
  });

  it('should return empty answer when nothing after think tag', () => {
    expect(parseReasoningContent('<think>reasoning</think>')).toEqual(['reasoning', '']);
  });

  it('should preserve raw answer content after think tag', () => {
    expect(parseReasoningContent('<think>reasoning</think>\n')).toEqual(['reasoning', '\n']);
    expect(parseReasoningContent('<think>reasoning</think>\n\nanswer')).toEqual([
      'reasoning',
      '\n\nanswer'
    ]);
    expect(
      parseReasoningContent('<think>reasoning</think>\n\u3000\u3000第一段\n\n\u3000\u3000第二段')
    ).toEqual(['reasoning', '\n\u3000\u3000第一段\n\n\u3000\u3000第二段']);
  });

  it('should handle multiline think content', () => {
    expect(parseReasoningContent('<think>line1\nline2</think>answer')).toEqual([
      'line1\nline2',
      'answer'
    ]);
  });

  it('should only match first think tag', () => {
    expect(parseReasoningContent('<think>first</think>mid<think>second</think>end')).toEqual([
      'first',
      'mid<think>second</think>end'
    ]);
  });
});

describe('parseLLMStreamResponse', () => {
  describe('Parse reasoning stream content test', async () => {
    const partList = [
      {
        data: [{ content: '你好1' }, { content: '你好2' }, { content: '你好3' }],
        correct: { answer: '你好1你好2你好3', reasoning: '' }
      },
      {
        data: [
          { reasoning_content: '这是' },
          { reasoning_content: '思考' },
          { reasoning_content: '过程' },
          { content: '你好1' },
          { content: '你好2' },
          { content: '你好3' }
        ],
        correct: { answer: '你好1你好2你好3', reasoning: '这是思考过程' }
      },
      {
        data: [
          { content: '<t' },
          { content: 'hink>' },
          { content: '这是' },
          { content: '思考' },
          { content: '过程' },
          { content: '</think>' },
          { content: '你好1' },
          { content: '你好2' },
          { content: '你好3' }
        ],
        correct: { answer: '你好1你好2你好3', reasoning: '这是思考过程' }
      },
      {
        data: [
          { content: '<think>' },
          { content: '这是' },
          { content: '思考' },
          { content: '过程' },
          { content: '</think>' },
          { content: '你好1' },
          { content: '你好2' },
          { content: '你好3' }
        ],
        correct: { answer: '你好1你好2你好3', reasoning: '这是思考过程' }
      },
      {
        data: [
          { content: '<think>这是' },
          { content: '思考' },
          { content: '过程' },
          { content: '</think>' },
          { content: '你好1' },
          { content: '你好2' },
          { content: '你好3' }
        ],
        correct: { answer: '你好1你好2你好3', reasoning: '这是思考过程' }
      },
      {
        data: [
          { content: '<think>这是' },
          { content: '思考' },
          { content: '过程</' },
          { content: 'think>' },
          { content: '你好1' },
          { content: '你好2' },
          { content: '你好3' }
        ],
        correct: { answer: '你好1你好2你好3', reasoning: '这是思考过程' }
      },
      {
        data: [
          { content: '<think>这是' },
          { content: '思考' },
          { content: '过程</think>' },
          { content: '你好1' },
          { content: '你好2' },
          { content: '你好3' }
        ],
        correct: { answer: '你好1你好2你好3', reasoning: '这是思考过程' }
      },
      {
        data: [
          { content: '<think>这是' },
          { content: '思考' },
          { content: '过程</think>你好1' },
          { content: '你好2' },
          { content: '你好3' }
        ],
        correct: { answer: '你好1你好2你好3', reasoning: '这是思考过程' }
      },
      {
        data: [{ content: '<think>这是' }, { content: '思考过程</think>\n' }],
        correct: { answer: '\n', reasoning: '这是思考过程' }
      },
      {
        data: [{ content: '<think>这是' }, { content: '思考过程</think>\n' }, { content: '你好1' }],
        correct: { answer: '\n你好1', reasoning: '这是思考过程' }
      },
      {
        data: [{ content: '<think>这是' }, { content: '思考过程</think>\n\n你好1' }],
        correct: { answer: '\n\n你好1', reasoning: '这是思考过程' }
      },
      {
        data: [{ reasoning_content: '这是思考过程' }, { content: '\n' }, { content: '你好1' }],
        correct: { answer: '\n你好1', reasoning: '这是思考过程' }
      },
      {
        data: [
          { reasoning_content: '这是思考过程' },
          { content: '\n' },
          { content: '\u3000' },
          { content: '\u3000第一段' },
          { content: '\n\n\u3000\u3000第二段' }
        ],
        correct: {
          answer: '\n\u3000\u3000第一段\n\n\u3000\u3000第二段',
          reasoning: '这是思考过程'
        }
      },
      {
        data: [
          { content: '<think>这是' },
          { content: '思考' },
          { content: '过程</th' },
          { content: '假的' },
          { content: '你好2' },
          { content: '你好3' },
          { content: '过程</think>你好1' },
          { content: '你好2' },
          { content: '你好3' }
        ],
        correct: { answer: '你好1你好2你好3', reasoning: '这是思考过程</th假的你好2你好3过程' }
      },
      {
        data: [
          { content: '<think>这是' },
          { content: '思考' },
          { content: '过程</th' },
          { content: '假的' },
          { content: '你好2' },
          { content: '你好3' }
        ],
        correct: { answer: '', reasoning: '这是思考过程</th假的你好2你好3' }
      },
      // 思考内容中的 "<" 不能吞掉随后到达的 </think>
      {
        data: [
          { content: '<think>' },
          { content: 'check a <' },
          { content: 'b.</think>' },
          { content: 'Answer' }
        ],
        correct: { answer: 'Answer', reasoning: 'check a <b.' }
      },
      {
        data: [
          { content: '<think>' },
          { content: 'if n<' },
          { content: '5 then ok</think>The answer is 4' }
        ],
        correct: { answer: 'The answer is 4', reasoning: 'if n<5 then ok' }
      },
      {
        data: [
          { content: '<think>' },
          { content: 'so x' },
          { content: '<' },
          { content: 'y' },
          { content: '.</' },
          { content: 'think' },
          { content: '>' },
          { content: '\n\nThe answer is 4' }
        ],
        correct: { answer: '\n\nThe answer is 4', reasoning: 'so x<y.' }
      },
      {
        data: [{ content: '<think>这是思考过程</think>你好1' }, { content: '你好2' }],
        correct: { answer: '你好1你好2', reasoning: '这是思考过程' }
      }
    ];

    // Remove think
    partList.forEach((part, index) => {
      it(`Reasoning test:${index}`, () => {
        const { parsePart } = parseLLMStreamResponse();

        let answer = '';
        let reasoning = '';
        part.data.forEach((item) => {
          const formatPart = {
            choices: [
              {
                delta: {
                  role: 'assistant',
                  content: item.content,
                  reasoning_content: item.reasoning_content
                }
              }
            ]
          };
          const { reasoningContent, content } = parsePart({
            part: formatPart,
            parseThinkTag: true,
            retainDatasetCite: false
          });
          answer += content;
          reasoning += reasoningContent;
        });
        expect(answer).toBe(part.correct.answer);
        expect(reasoning).toBe(part.correct.reasoning);
      });
    });

    it('flushes a buffered partial </think> as reasoning when the stream ends', () => {
      const { parsePart } = parseLLMStreamResponse();
      const parts = [
        { content: '<think>' },
        { content: '思考 a<' },
        { content: '', finish_reason: 'stop' as const }
      ];

      let answer = '';
      let reasoning = '';
      parts.forEach(({ content, finish_reason }) => {
        const result = parsePart({
          part: { choices: [{ delta: { content }, finish_reason }] },
          parseThinkTag: true,
          retainDatasetCite: false
        });
        answer += result.content;
        reasoning += result.reasoningContent;
      });

      expect(answer).toBe('');
      expect(reasoning).toBe('思考 a<');
    });

    it('emits a short non-think prefix immediately without waiting for <think> length', () => {
      const { parsePart } = parseLLMStreamResponse();
      const first = parsePart({
        part: { choices: [{ delta: { content: 'OK' } }] },
        parseThinkTag: true,
        retainDatasetCite: false
      });

      expect(first).toMatchObject({
        reasoningContent: '',
        content: 'OK',
        responseContent: 'OK'
      });
    });

    it.each([
      { label: 'partial </think>', content: '<think>a<', reasoning: '<', answer: '', stream: '' },
      { label: 'partial <think>', content: '<t', reasoning: '', answer: '<t', stream: '<t' },
      { label: 'dataset cite', content: 'see more [1', reasoning: '', answer: '', stream: '[1' }
    ])(
      'settles a buffered $label once when the consumer closes the stream',
      ({ content, reasoning, answer, stream }) => {
        const { parsePart, getResponseData } = parseLLMStreamResponse();
        const options = { parseThinkTag: true, retainDatasetCite: false };
        parsePart({ part: { choices: [{ delta: { content } }] }, ...options });

        const rest = parsePart({ part: {}, ...options, isStreamClosed: true });
        expect(rest).toMatchObject({
          reasoningContent: reasoning,
          content: answer,
          responseContent: stream,
          finishReason: null
        });
        expect(parsePart({ part: {}, ...options, isStreamClosed: true })).toMatchObject({
          reasoningContent: '',
          content: '',
          responseContent: ''
        });
        expect(getResponseData().finish_reason).toBeNull();
      }
    );
  });

  describe('Parse dataset cite content test', async () => {
    const partList = [
      {
        // 完整的
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[67e517e74767063e882d6861](CITE)' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767063e882d6861](CITE)',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 只要 objectId
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861]' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767063e882d6861]',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 满足替换条件的
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767063e882d6861](',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 满足替换条件的
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](C' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767063e882d6861](C',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 满足替换条件的
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CI' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767063e882d6861](CI',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 满足替换条件的
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CIT' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767063e882d6861](CIT',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 满足替换条件的
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CITE' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767063e882d6861](CITE',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 缺失结尾
        data: [
          { content: '知识库问答系统' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CITE' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767063e882d6861](CITE',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 非 ObjectId 的外部知识库分块引用（例如 16/20 位 ID）同样需要去除
        data: [
          { content: '知识库问答系统' },
          { content: '[67e517e747' },
          { content: '67882d' },
          { content: '6861](CITE)' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767882d6861](CITE)',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 非 CITE/QUOTE 且非 24 位 ObjectId 的普通链接保留
        data: [
          { content: '知识库问答系统' },
          { content: '[67e517e747' },
          { content: '67882d' },
          { content: '6861](LINK)' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767882d6861](LINK)',
          responseContent: '知识库问答系统[67e517e74767882d6861](LINK)'
        }
      },
      {
        // 其他链接
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[](https://fastgpt.cn)' }
        ],
        correct: {
          content: '知识库问答系统[](https://fastgpt.cn)',
          responseContent: '知识库问答系统[](https://fastgpt.cn)'
        }
      },
      {
        // 不完整的其他链接
        data: [{ content: '知识库' }, { content: '问答系统' }, { content: '[](https://fastgp' }],
        correct: {
          content: '知识库问答系统[](https://fastgp',
          responseContent: '知识库问答系统[](https://fastgp'
        }
      },
      {
        // 开头
        data: [{ content: '[知识库' }, { content: '问答系统' }, { content: '[](https://fastgp' }],
        correct: {
          content: '[知识库问答系统[](https://fastgp',
          responseContent: '[知识库问答系统[](https://fastgp'
        }
      },
      {
        // 结尾
        data: [{ content: '知识库' }, { content: '问答系统' }, { content: '[' }],
        correct: {
          content: '知识库问答系统[',
          responseContent: '知识库问答系统['
        }
      },
      {
        // 中间
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[' },
          { content: '问答系统]' }
        ],
        correct: {
          content: '知识库问答系统[问答系统]',
          responseContent: '知识库问答系统[问答系统]'
        }
      },
      {
        // 双链接
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[](https://fastgpt.cn)' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CITE)' }
        ],
        correct: {
          content: '知识库问答系统[](https://fastgpt.cn)[67e517e74767063e882d6861](CITE)',
          responseContent: '知识库问答系统[](https://fastgpt.cn)'
        }
      },
      {
        // 双链接缺失部分
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[](https://fastgpt.cn)' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CIT' }
        ],
        correct: {
          content: '知识库问答系统[](https://fastgpt.cn)[67e517e74767063e882d6861](CIT',
          responseContent: '知识库问答系统[](https://fastgpt.cn)'
        }
      },
      {
        // 双Cite
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CITE)' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CITE)' }
        ],
        correct: {
          content: '知识库问答系统[67e517e74767063e882d6861](CITE)[67e517e74767063e882d6861](CITE)',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 双Cite-第一个普通链接 + 第二个真Cite
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[67e517e747' },
          { content: '6861](OTHER)' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CITE)' }
        ],
        correct: {
          content: '知识库问答系统[67e517e7476861](OTHER)[67e517e74767063e882d6861](CITE)',
          responseContent: '知识库问答系统[67e517e7476861](OTHER)'
        }
      },
      {
        // [id](CITE)
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[i' },
          { content: 'd](CITE)' },
          { content: '[67e517e747' },
          { content: '67063e882d' },
          { content: '6861](CITE)' }
        ],
        correct: {
          content: '知识库问答系统[id](CITE)[67e517e74767063e882d6861](CITE)',
          responseContent: '知识库问答系统'
        }
      },
      {
        // [id](CITE)
        data: [
          { content: '知识库' },
          { content: '问答系统' },
          { content: '[i' },
          { content: 'd](CITE)' }
        ],
        correct: {
          content: '知识库问答系统[id](CITE)',
          responseContent: '知识库问答系统'
        }
      },
      {
        // 中文标题后的跨分片引用不被已闭合括号截断
        data: [
          { content: '【资料】[' },
          { content: '0123456789abcdef01234567](C' },
          { content: 'ITE) end' }
        ],
        correct: {
          content: '【资料】[0123456789abcdef01234567](CITE) end',
          responseContent: '【资料】 end'
        }
      },
      {
        // 混合中文括号、普通 Markdown 链接与连续跨分片引用
        data: [
          { content: '【资料】[docs](https://example.com)[' },
          { content: '0123456789abcdef01234567](C' },
          { content: 'ITE)[67e517e74767063e882d6861](CITE) end' }
        ],
        correct: {
          content:
            '【资料】[docs](https://example.com)[0123456789abcdef01234567](CITE)[67e517e74767063e882d6861](CITE) end',
          responseContent: '【资料】[docs](https://example.com) end'
        }
      },
      {
        // 36-char UUID external dataset cite streamed across multiple small chunks (> 32 chars)
        data: [
          { content: '外部知识库' },
          { content: '[6f9619ff-' },
          { content: '8b86-d011-' },
          { content: 'b42d-00cf4fc9' },
          { content: '64ff](CITE)' },
          { content: '正文继续' }
        ],
        correct: {
          content: '外部知识库[6f9619ff-8b86-d011-b42d-00cf4fc964ff](CITE)正文继续',
          responseContent: '外部知识库正文继续'
        }
      },
      {
        // 16-char hex RAGFlow cite + normal markdown link preserved
        data: [
          { content: '参考 [官网](https://example.com) 与' },
          { content: '[a1b2c3d4e5' },
          { content: 'f67890](QUOTE)' },
          { content: ' 结束' }
        ],
        correct: {
          content: '参考 [官网](https://example.com) 与[a1b2c3d4e5f67890](QUOTE) 结束',
          responseContent: '参考 [官网](https://example.com) 与 结束'
        }
      },
      {
        // streamed <video data-cite-ids="..."> tag split across chunks
        data: [
          { content: '第一段\n<vi' },
          { content: 'deo data-cite-id' },
          { content: 's="67e517e74767063e882d6861"></v' },
          { content: 'ideo>\n第二段' }
        ],
        correct: {
          content: '第一段\n<video data-cite-ids="67e517e74767063e882d6861"></video>\n第二段',
          responseContent: '第一段\n第二段'
        }
      },
      {
        // external <video src="..."> tag should pass through untouched
        data: [
          { content: '外链：<vi' },
          { content: 'deo src="https://example.com/a.mp4"></video>' }
        ],
        correct: {
          content: '外链：<video src="https://example.com/a.mp4"></video>',
          responseContent: '外链：<video src="https://example.com/a.mp4"></video>'
        }
      },
      {
        // normal ts code block should pass through untouched
        data: [{ content: '示例：\n```ts\nconst a = 1;\n```' }],
        correct: {
          content: '示例：\n```ts\nconst a = 1;\n```',
          responseContent: '示例：\n```ts\nconst a = 1;\n```'
        }
      }
    ];

    partList.forEach((part, index) => {
      it(`Dataset cite test: ${index}`, () => {
        const { parsePart } = parseLLMStreamResponse();

        let answer = '';
        let responseContent = '';
        const list = [...part.data, { content: '' }];
        list.forEach((item, index) => {
          const formatPart = {
            choices: [
              {
                delta: {
                  role: 'assistant',
                  content: item.content,
                  reasoning_content: ''
                },
                finish_reason: (index === list.length - 2 ? 'stop' : null) as CompletionFinishReason
              }
            ]
          };
          const { content, responseContent: newResponseContent } = parsePart({
            part: formatPart,
            parseThinkTag: false,
            retainDatasetCite: false
          });
          answer += content;
          responseContent += newResponseContent;
        });

        expect(answer).toEqual(part.correct.content);
        expect(responseContent).toEqual(part.correct.responseContent);
      });
    });
  });
});

describe('parseJsonArgs', () => {
  it('should parse valid JSON string', () => {
    const result = parseJsonArgs<{ a: number }>('{"a": 1}');
    expect(result).toEqual({ a: 1 });
  });

  it('should parse JSON5 (unquoted keys)', () => {
    const result = parseJsonArgs<{ a: number }>('{a: 1}');
    expect(result).toEqual({ a: 1 });
  });

  it('should parse JSON with trailing commas', () => {
    const result = parseJsonArgs<{ a: number; b: string }>('{a: 1, b: "hello",}');
    expect(result).toEqual({ a: 1, b: 'hello' });
  });

  it('should repair and parse broken JSON (missing closing brace)', () => {
    const result = parseJsonArgs<{ a: number }>('{a: 1');
    expect(result).toEqual({ a: 1 });
  });

  it('should extract JSON from surrounding text', () => {
    const result = parseJsonArgs<{ key: string }>('prefix {"key": "value"} suffix');
    expect(result).toEqual({ key: 'value' });
  });

  it('should parse array JSON', () => {
    const result = parseJsonArgs<number[]>('[1, 2, 3]');
    expect(result).toEqual([1, 2, 3]);
  });

  it('should return undefined for completely invalid input', () => {
    // jsonrepair returns the string as-is, json5 parses it as a string — not an object
    // Only truly unparseable input (e.g. unmatched braces with garbage) returns undefined
    const result = parseJsonArgs('{{{invalid');
    expect(result).toBeUndefined();
  });

  it('should return undefined for empty string', () => {
    const result = parseJsonArgs('');
    expect(result).toBeUndefined();
  });

  it('should parse nested objects', () => {
    const result = parseJsonArgs<{ a: { b: number } }>('{"a": {"b": 2}}');
    expect(result).toEqual({ a: { b: 2 } });
  });
});
