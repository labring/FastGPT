import { describe, expect, it } from 'vitest';
import {
  buildWorkflowCustomHeaders,
  resolveHttpToolSetEditorState
} from '@/pageComponents/app/detail/Edit/HTTPTools/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ContentTypes } from '@fastgpt/global/core/workflow/constants';
import { StoreSecretValueTypeSchema } from '@fastgpt/global/common/secret/type';
import { PublishAppBodySchema } from '@fastgpt/global/openapi/core/app/version/api';

describe('buildWorkflowCustomHeaders', () => {
  it('moves values out of customHeaders and preserves unchanged secrets', () => {
    const result = buildWorkflowCustomHeaders({
      headers: [
        { key: 'X-New', value: 'new-value', edited: true },
        { key: 'X-Legacy', value: 'legacy-value' },
        { key: 'X-Cipher', value: '', secretKey: 'X-Cipher' },
        { key: 'X-Renamed', value: '', secretKey: 'X-Old' },
        { key: 'X-Plain', value: '', secretKey: 'X-Plain' },
        { key: 'X-Cleared', value: '', secretKey: 'X-Cleared', edited: true },
        { key: 'X-Empty', value: '' },
        { key: '', value: 'ignored' }
      ],
      storedSecrets: {
        'X-Cipher': { value: '', secret: 'ciphertext' },
        'X-Old': { value: '', secret: 'renamed-ciphertext' },
        'X-Plain': { value: 'pending-plaintext', secret: '' },
        'X-Cleared': { value: '', secret: 'removed-ciphertext' }
      }
    });

    expect(JSON.parse(result.customHeaders)).toEqual({
      'X-New': '',
      'X-Legacy': '',
      'X-Cipher': '',
      'X-Renamed': '',
      'X-Plain': '',
      'X-Cleared': '',
      'X-Empty': ''
    });
    expect(result.headerSecret).toEqual({
      'X-New': { value: 'new-value' },
      'X-Legacy': { value: 'legacy-value' },
      'X-Cipher': { value: '', secret: 'ciphertext' },
      'X-Renamed': { value: '', secret: 'renamed-ciphertext' },
      'X-Plain': { value: 'pending-plaintext', secret: '' }
    });
    const newHeaders = buildWorkflowCustomHeaders({
      headers: [{ key: 'Authorization', value: 'Bearer token' }],
      storedSecrets: {}
    });
    expect(StoreSecretValueTypeSchema.safeParse(newHeaders.headerSecret).success).toBe(true);
    expect(
      PublishAppBodySchema.safeParse({
        nodes: [
          {
            nodeId: 'tool-set-1',
            flowNodeType: 'toolSet',
            name: 'Tools',
            inputs: [],
            outputs: [],
            toolConfig: {
              httpToolSet: {
                apiSchemaUrl: 'https://example.com/openapi.json',
                customHeaders: newHeaders.customHeaders,
                headerSecret: newHeaders.headerSecret,
                toolList: []
              }
            }
          }
        ]
      }).success
    ).toBe(true);
  });

  it('returns empty values when no request headers exist', () => {
    expect(buildWorkflowCustomHeaders({ headers: [], storedSecrets: {} })).toEqual({
      customHeaders: '{}',
      headerSecret: {}
    });
  });

  it('does not revive a deleted secret when a header with the same key is added again', () => {
    const result = buildWorkflowCustomHeaders({
      headers: [{ key: 'X-API-Key', value: '' }],
      storedSecrets: { 'X-API-Key': { value: '', secret: 'removed-ciphertext' } }
    });

    expect(result.headerSecret).toEqual({});
  });
});

describe('resolveHttpToolSetEditorState', () => {
  it('treats missing or strictly valid HTTP toolsets (including empty list) as editable', () => {
    expect(resolveHttpToolSetEditorState(undefined)).toEqual({ status: 'editable' });
    expect(
      resolveHttpToolSetEditorState({
        baseUrl: 'https://api.example.com',
        toolList: []
      })
    ).toEqual({
      status: 'editable',
      toolSet: {
        baseUrl: 'https://api.example.com',
        toolList: []
      }
    });
    expect(
      resolveHttpToolSetEditorState({
        baseUrl: 'https://api.example.com',
        toolList: [
          {
            name: 'validJson',
            description: 'Valid JSON tool',
            path: '/valid',
            method: 'POST',
            staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
          }
        ]
      })
    ).toMatchObject({
      status: 'editable',
      toolSet: {
        toolList: [expect.objectContaining({ name: 'validJson' })]
      }
    });
  });

  it('classifies mixed toolsets with unknown staticBody.type as unsupported without collapsing to empty list', () => {
    const state = resolveHttpToolSetEditorState({
      baseUrl: 'https://api.example.com',
      toolList: [
        {
          name: 'validJson',
          description: 'Valid JSON tool',
          path: '/valid',
          method: 'POST',
          staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
        },
        {
          name: 'futureGraphql',
          description: 'Future GraphQL tool',
          path: '/graphql',
          method: 'POST',
          staticBody: { type: UNKNOWN_ENUM_VALUE, content: '{ viewer { id } }' }
        }
      ]
    });

    expect(state.status).toBe('unsupported');
    expect(state.toolSet?.toolList.map((tool) => tool.name)).toEqual([
      'validJson',
      'futureGraphql'
    ]);
    expect(resolveHttpToolSetEditorState({ toolId: 'external-ref', toolList: [] })).toEqual({
      status: 'unsupported'
    });
  });
});
