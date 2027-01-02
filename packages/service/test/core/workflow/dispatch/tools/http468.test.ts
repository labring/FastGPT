import { createTestWorkflowDispatch } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ContentTypes,
  NodeInputKeyEnum,
  NodeOutputKeyEnum
} from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { PRIVATE_URL_TEXT } from '@fastgpt/service/common/system/utils';

const axiosMock = vi.hoisted(() => vi.fn());
const isInternalAddressMock = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/common/api/axios', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/common/api/axios')>();
  return {
    ...mod,
    axios: axiosMock
  };
});

vi.mock('@fastgpt/service/common/system/utils', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/common/system/utils')>();
  return {
    ...mod,
    isInternalAddress: isInternalAddressMock
  };
});

import { dispatchHttp468Request as dispatchHttp468RequestWithoutContext } from '@fastgpt/service/core/workflow/dispatch/tools/http468';
const dispatchHttp468Request = createTestWorkflowDispatch(dispatchHttp468RequestWithoutContext);

const buildProps = (httpContentType: ContentTypes) =>
  ({
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1'
    },
    chatId: 'chat-1',
    responseChatItemId: 'response-1',
    variableContext: {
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

  it('专用请求头只用于发送，节点详情原样保留普通头', async () => {
    const props = buildProps(ContentTypes.none);
    props.params[NodeInputKeyEnum.headerSecret] = { 'X-Secret': { value: 'token-1234' } };
    props.params[NodeInputKeyEnum.httpHeaders] = [
      { key: 'X-API-Key', type: 'string', value: 'tenant-a' }
    ];
    const result = await dispatchHttp468Request(props);
    expect(axiosMock.mock.calls[0][0].headers).toMatchObject({
      'X-Secret': 'token-1234',
      'X-API-Key': 'tenant-a'
    });
    expect(result.responseData?.headers).toEqual({ 'X-API-Key': 'tenant-a' });
  });

  it.each(
    [ContentTypes.formData, ContentTypes.xWwwFormUrlencoded].flatMap((httpContentType) =>
      [true, false].map((hasType) => ({ httpContentType, hasType }))
    )
  )(
    'sends persisted $httpContentType entries and skips empty keys (type saved: $hasType)',
    async ({ httpContentType, hasType }) => {
      const props = buildProps(httpContentType);
      for (const key of [
        NodeInputKeyEnum.httpHeaders,
        NodeInputKeyEnum.httpParams,
        NodeInputKeyEnum.httpFormBody
      ]) {
        if (!hasType)
          props.params[key] = props.params[key].map(
            ({ key, value }: { key: string; value: string }) => ({ key, value })
          );
      }
      props.params = JSON.parse(JSON.stringify(props.params));
      const before = structuredClone(props.params);
      await dispatchHttp468Request(props);

      const request = axiosMock.mock.calls[0][0];
      expect(request.headers).toMatchObject({ 'X-Valid': 'header' });
      expect(Object.keys(request.headers)).not.toContain('');
      expect(request.params).toEqual({ validParam: 'param' });
      expect(Object.fromEntries(request.data)).toEqual({ validField: 'field' });
      expect(props.params).toEqual(before);
    }
  );
});

describe('dispatchHttp468Request JSON body variables', () => {
  beforeEach(() => {
    axiosMock.mockReset();
    axiosMock.mockResolvedValue({ data: {} });
    isInternalAddressMock.mockReset();
    isInternalAddressMock.mockResolvedValue(false);
  });

  it.each([
    '{"raw": {{profile}}, "text": "Profile: {{profile}}"}',
    '{"text": "Profile: {{profile}}", "raw": {{profile}}}',
    `{raw: {{profile}}, /* " */ text: 'Profile: {{profile}}'}`,
    `{text: 'Profile: {{profile}}', // "\n raw: {{profile}}}`
  ])('sends a variable used inside and outside quotes: %s', async (httpJsonBody) => {
    const profile = { name: `O'Brien said "hello"\non C:\\tmp` };
    const props = buildProps(ContentTypes.json);
    props.variableContext = { toRuntimeRecord: () => ({ profile }) };
    props.params[NodeInputKeyEnum.httpJsonBody] = httpJsonBody;

    await dispatchHttp468Request(props);

    expect(axiosMock.mock.calls[0][0].data).toEqual({
      raw: profile,
      text: `Profile: ${JSON.stringify(profile)}`
    });
  });

  it.each([`note: '5"',`, '/* " */', '// "\u2028'])(
    'keeps repeated raw values outside JSON5 strings and comments: %s',
    async (separator) => {
      const props = buildProps(ContentTypes.json);
      props.params[NodeInputKeyEnum.httpJsonBody] = `{a: {{missing}}, ${separator} b: {{missing}}}`;

      await dispatchHttp468Request(props);

      expect(axiosMock.mock.calls[0][0].data).toMatchObject({ a: null, b: null });
    }
  );

  it('keeps literal opening braces before a raw node reference', async () => {
    const props = buildProps(ContentTypes.json);
    props.params[NodeInputKeyEnum.httpJsonBody] = '{prefix: "{{", value: {{$node.missing$}}}';

    await dispatchHttp468Request(props);

    expect(axiosMock.mock.calls[0][0].data).toEqual({ prefix: '{{', value: null });
  });

  it('keeps serialized text consistent after recursive substitution', async () => {
    const props = buildProps(ContentTypes.json);
    const variables = { profile: { name: '{{name}}' }, name: 'A"B' };
    props.variableContext = { toRuntimeRecord: () => variables };
    props.params[NodeInputKeyEnum.httpJsonBody] = '{raw: {{profile}}, text: "{{profile}}"}';

    await dispatchHttp468Request(props);

    const raw = { name: variables.name };
    expect(axiosMock.mock.calls[0][0].data).toEqual({ raw, text: JSON.stringify(raw) });
  });
});

describe('dispatchHttp468Request error body', () => {
  beforeEach(() => {
    axiosMock.mockReset();
    isInternalAddressMock.mockReset();
    isInternalAddressMock.mockResolvedValue(false);
  });

  const rejectWith = (error: unknown) => {
    axiosMock.mockRejectedValue(error);
    return dispatchHttp468Request(buildProps(ContentTypes.json));
  };

  it('surfaces a non-message JSON body in the node error text', async () => {
    const axiosError = Object.assign(new Error('Request failed with status code 400'), {
      name: 'AxiosError',
      code: 'ERR_BAD_REQUEST',
      status: 400,
      config: { method: 'post' },
      response: {
        status: 400,
        data: { detail: 'sku missing' }
      }
    });

    const result = await rejectWith(axiosError);

    expect(result.rawError).toBeInstanceOf(UserConfigError);
    expect((result.rawError as UserConfigError).cause).toBe(axiosError);
    const errorText = result[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText;

    expect(errorText).toContain('Request failed with status code 400');
    expect(errorText).toContain('sku missing');
    expect(errorText).toContain(JSON.stringify({ detail: 'sku missing' }));
    expect(result.error?.[NodeOutputKeyEnum.error]).toBe(errorText);
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]?.error).toBe(errorText);
    expect(result.error?.[NodeOutputKeyEnum.httpRawError]).toEqual({
      message: 'Request failed with status code 400',
      data: { detail: 'sku missing' },
      name: 'AxiosError',
      method: 'post',
      code: 'ERR_BAD_REQUEST',
      status: 400
    });
  });

  it('does not append the body again when the error text already contains it', async () => {
    const axiosError = Object.assign(
      new Error('Request failed with status code 400: sku missing'),
      {
        response: { data: 'sku missing' }
      }
    );

    const result = await rejectWith(axiosError);
    const errorText = result[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText;

    expect(errorText).toBe('Request failed with status code 400: sku missing');
    expect(result.error?.[NodeOutputKeyEnum.httpRawError]?.data).toBe('sku missing');
  });

  it('shares sanitized text across error outputs without losing fields after a URL', async () => {
    const data = {
      url: 'https://api.example.com/resource',
      detail: 'sku missing ns-demo-secret'
    };
    const result = await rejectWith(
      Object.assign(new Error('Request failed with status code 400'), {
        response: { data }
      })
    );
    const errorText =
      'Request failed with status code 400\n{"url":"https://xxx","detail":"sku missing xxx"}';

    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText).toBe(errorText);
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe(errorText);
    expect(result.error?.[NodeOutputKeyEnum.error]).toBe(errorText);
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]?.error).toBe(errorText);
    expect(result.error?.[NodeOutputKeyEnum.httpRawError]?.data).toEqual(data);
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.httpErrorResult?.data).toEqual(data);
    expect(result.error?.[NodeOutputKeyEnum.httpRawError]).not.toHaveProperty('rawText');
  });

  it('caps a huge response body in the node error text', async () => {
    const detail = 'x'.repeat(2500);
    const axiosError = Object.assign(new Error('Request failed with status code 400'), {
      response: { data: { detail } }
    });

    const result = await rejectWith(axiosError);
    const errorText = result[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText ?? '';
    const bodyStart = errorText.indexOf('\n');
    const snippet = bodyStart >= 0 ? errorText.slice(bodyStart + 1) : errorText;

    expect(errorText).toContain('Request failed with status code 400');
    expect(snippet.startsWith('{"detail":"xxx')).toBe(true);
    expect(snippet.endsWith('...')).toBe(true);
    expect(snippet.length).toBe(2003);
    expect(errorText).not.toContain(detail);
    expect(result.error?.[NodeOutputKeyEnum.httpRawError]?.data).toEqual({ detail });
  });

  it.each([
    { label: 'empty URL', params: { [NodeInputKeyEnum.httpReqUrl]: '' } },
    { label: 'invalid headers', params: { [NodeInputKeyEnum.httpHeaders]: {} } },
    { label: 'invalid JSON body', params: { [NodeInputKeyEnum.httpJsonBody]: '{' } }
  ])(
    'classifies $label as a configuration failure before sending a request',
    async ({ params }) => {
      const props = buildProps(ContentTypes.json);
      Object.assign(props.params, params);

      await expect(dispatchHttp468Request(props)).rejects.toBeInstanceOf(UserConfigError);
      expect(axiosMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    { label: 'SSRF refusal', blocked: true, error: PRIVATE_URL_TEXT },
    { label: 'timeout', blocked: false, error: new Error('Request timed out') },
    { label: 'string rejection', blocked: false, error: 'Connection refused' },
    { label: 'empty rejection', blocked: false, error: undefined }
  ])('classifies $label and retains its original cause', async ({ blocked, error }) => {
    isInternalAddressMock.mockResolvedValue(blocked);
    const result = await rejectWith(error);

    expect(result.rawError).toBeInstanceOf(UserConfigError);
    expect((result.rawError as UserConfigError).cause).toBe(error);
    expect(result.error).toBeDefined();
    if (blocked) expect(axiosMock).not.toHaveBeenCalled();
  });

  it('keeps errors in successful-response processing as system failures', async () => {
    const error = new Error('Unexpected response getter failure');
    const data = Object.defineProperty({}, 'value', {
      enumerable: true,
      get() {
        throw error;
      }
    });
    axiosMock.mockResolvedValue({ data });
    const props = buildProps(ContentTypes.json);
    props.node.outputs = [{ id: 'value', key: 'value' }];

    const result = await dispatchHttp468Request(props);

    expect(result.rawError).toBe(error);
  });

  it.each([
    { body: 'plain text', displayed: { content: 'plain text' } },
    { body: '{"message":"ok"}', displayed: { message: 'ok' } }
  ])('keeps a successful raw-text request normal: $body', async ({ body, displayed }) => {
    axiosMock.mockResolvedValue({ data: { value: false } });
    const props = buildProps(ContentTypes.raw);
    props.params[NodeInputKeyEnum.httpJsonBody] = body;
    props.node.outputs = [{ id: 'missing', key: 'missing' }];

    const result = await dispatchHttp468Request(props);

    expect(axiosMock.mock.calls[0][0].data).toBe(body);
    expect(result.responseData?.body).toEqual(displayed);
    expect(result.data).toMatchObject({ [NodeOutputKeyEnum.httpRawResponse]: { value: false } });
    expect(result).not.toHaveProperty('rawError');
    expect(result).not.toHaveProperty('error');
  });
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

    expect(result).not.toHaveProperty('rawError');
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

  it('returns array for slice syntax with start/step/negative index and scalar for colon keys', async () => {
    axiosMock.mockResolvedValue({
      data: {
        list: ['a', 'b', 'c'],
        meta: { 'a:b': 'colon-val', '0:1': 'numeric-colon-val' }
      }
    });

    const props = buildProps(ContentTypes.json);
    props.node.outputs = [
      { id: 's1', key: '$.list[0:1]' },
      { id: 's2', key: '$.list[-1:]' },
      { id: 's3', key: '$.list[1:2:1]' },
      { id: 's4', key: '$.list[::2]' },
      { id: 's5', key: '$.list[:]' },
      { id: 's6', key: '$.list[0:]' },
      { id: 'k1', key: "$.meta['a:b']" },
      { id: 'k2', key: "$.meta['0:1']" },
      { id: 'k3', key: '$.list[0]' }
    ];

    const result = await dispatchHttp468Request(props);

    expect(result).not.toHaveProperty('rawError');
    expect(result.data).toMatchObject({
      '$.list[0:1]': ['a'],
      '$.list[-1:]': ['c'],
      '$.list[1:2:1]': ['b'],
      '$.list[::2]': ['a', 'c'],
      '$.list[:]': ['a', 'b', 'c'],
      '$.list[0:]': ['a', 'b', 'c'],
      "$.meta['a:b']": 'colon-val',
      "$.meta['0:1']": 'numeric-colon-val',
      '$.list[0]': 'a'
    });
  });

  it.each([
    { label: 'filter expression', key: '$.items[?(@.id == 1)]' },
    { label: 'script expression', key: '$.items[(@.length - 1)]' },
    { label: 'nested filter expression', key: '$..[?(@.items[?(@.id == 1)])]' },
    { label: 'prototype property filter', key: '$..[?(@.constructor)]' }
  ])('rejects $label as a UserConfigError without evaluating scripts', async ({ key }) => {
    axiosMock.mockResolvedValue({
      data: {
        items: [{ id: 1, name: 'first' }]
      }
    });

    const props = buildProps(ContentTypes.json);
    props.node.outputs = [{ id: 'out1', key }];

    const result = await dispatchHttp468Request(props);

    expect(result.rawError).toBeInstanceOf(UserConfigError);
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText).toContain(
      'prevented in JSONPath expression.'
    );
    expect(result.error?.[NodeOutputKeyEnum.error]).toContain('prevented in JSONPath expression.');
  });
});
