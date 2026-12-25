import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ContentTypes,
  NodeInputKeyEnum,
  NodeOutputKeyEnum
} from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';

const axiosMock = vi.hoisted(() => vi.fn());
const isInternalAddressMock = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/common/api/axios', () => ({
  axios: axiosMock
}));

vi.mock('@fastgpt/service/common/system/utils', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/common/system/utils')>();
  return {
    ...mod,
    isInternalAddress: isInternalAddressMock
  };
});

import { dispatchHttp468Request } from '@fastgpt/service/core/workflow/dispatch/tools/http468';

const buildProps = (httpContentType: ContentTypes) =>
  ({
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1'
    },
    chatId: 'chat-1',
    responseChatItemId: 'response-1',
    variableState: {
      toRuntimeRecord: () => ({ emptyKey: '' })
    },
    node: {
      outputs: []
    },
    runtimeNodesMap: new Map(),
    histories: [],
    params: {
      [NodeInputKeyEnum.httpReqUrl]: 'https://example.com',
      [NodeInputKeyEnum.httpMethod]: 'POST',
      [NodeInputKeyEnum.httpHeaders]: [
        { key: 'X-Valid', type: 'string', value: 'header' },
        { key: '', type: 'string', value: 'empty' },
        { key: '{{emptyKey}}', type: 'string', value: 'replaced-empty' }
      ],
      [NodeInputKeyEnum.httpParams]: [
        { key: 'validParam', type: 'string', value: 'param' },
        { key: '', type: 'string', value: 'empty' },
        { key: '{{emptyKey}}', type: 'string', value: 'replaced-empty' }
      ],
      [NodeInputKeyEnum.httpFormBody]: [
        { key: 'validField', type: 'string', value: 'field' },
        { key: '', type: 'string', value: 'empty' },
        { key: '{{emptyKey}}', type: 'string', value: 'replaced-empty' }
      ],
      [NodeInputKeyEnum.httpContentType]: httpContentType,
      [NodeInputKeyEnum.httpJsonBody]: ''
    }
  }) as any;

describe('dispatchHttp468Request empty keys', () => {
  beforeEach(() => {
    axiosMock.mockReset();
    axiosMock.mockResolvedValue({ data: {} });
    isInternalAddressMock.mockReset();
    isInternalAddressMock.mockResolvedValue(false);
  });

  it.each([ContentTypes.formData, ContentTypes.xWwwFormUrlencoded])(
    'silently skips empty keys for %s requests',
    async (httpContentType) => {
      await dispatchHttp468Request(buildProps(httpContentType));

      const request = axiosMock.mock.calls[0][0];
      expect(request.headers).toMatchObject({ 'X-Valid': 'header' });
      expect(Object.keys(request.headers)).not.toContain('');
      expect(request.params).toEqual({ validParam: 'param' });
      expect(Object.fromEntries(request.data)).toEqual({ validField: 'field' });
    }
  );
});

describe('dispatchHttp468Request JSONPath output extraction', () => {
  beforeEach(() => {
    axiosMock.mockReset();
    isInternalAddressMock.mockReset();
    isInternalAddressMock.mockResolvedValue(false);
  });

  it('extracts standard JSONPath expressions and preserves falsy and null values', async () => {
    axiosMock.mockResolvedValue({
      data: {
        message: 'ok',
        nil: null,
        zero: 0,
        flag: false,
        empty: '',
        data: {
          user: { name: 'alice' },
          list: [
            { id: 1, name: 'first' },
            { id: 2, name: 'second' }
          ]
        }
      }
    });

    const props = buildProps(ContentTypes.json);
    props.node.outputs = [
      { id: 'o1', key: 'message' },
      { id: 'o2', key: '$.data.user.name' },
      { id: 'o3', key: '$.data.list[0].name' },
      { id: 'o4', key: '$.data.list[*].id' },
      { id: 'o5', key: '$.data.list[:1]' },
      { id: 'o6', key: '$..name' },
      { id: 'o7', key: '$.nil' },
      { id: 'o8', key: '$.zero' },
      { id: 'o9', key: '$.flag' },
      { id: 'o10', key: '$.empty' },
      { id: 'o11', key: '$.missing' }
    ];

    const result = await dispatchHttp468Request(props);

    expect(result.error).toBeUndefined();
    expect(result.data).toMatchObject({
      message: 'ok',
      '$.data.user.name': 'alice',
      '$.data.list[0].name': 'first',
      '$.data.list[*].id': [1, 2],
      '$.data.list[:1]': [{ id: 1, name: 'first' }],
      '$..name': ['alice', 'first', 'second'],
      '$.nil': null,
      '$.zero': 0,
      '$.flag': false,
      '$.empty': '',
      '$.missing': undefined
    });
  });

  it.each([
    { label: 'filter expression', key: '$.items[?(@.id == 1)]' },
    { label: 'script expression', key: '$.items[(@.length - 1)]' },
    { label: 'nested filter expression', key: '$..[?(@.items[?(@.id == 1)])]' },
    { label: 'prototype property filter', key: '$..[?(@.constructor)]' }
  ])('rejects $label without evaluating scripts', async ({ key }) => {
    axiosMock.mockResolvedValue({
      data: {
        items: [{ id: 1, name: 'first' }]
      }
    });

    const props = buildProps(ContentTypes.json);
    props.node.outputs = [{ id: 'out1', key }];

    const result = await dispatchHttp468Request(props);

    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText).toContain(
      'prevented in JSONPath expression.'
    );
    expect(result.error?.[NodeOutputKeyEnum.error]).toContain('prevented in JSONPath expression.');
  });
});
