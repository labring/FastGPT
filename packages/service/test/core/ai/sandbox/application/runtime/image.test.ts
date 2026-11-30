import { describe, expect, it } from 'vitest';

import { isSandboxRuntimeImageMatched } from '@fastgpt/service/core/ai/sandbox/application/runtime/image';

describe('isSandboxRuntimeImageMatched', () => {
  it('compares normalized image strings strictly', () => {
    expect(isSandboxRuntimeImageMatched(undefined, undefined)).toBe(true);
    expect(isSandboxRuntimeImageMatched('', 'team/runtime:v1')).toBe(true);
    expect(isSandboxRuntimeImageMatched('team/runtime:v2', '  team/runtime:v2  ')).toBe(true);
    expect(isSandboxRuntimeImageMatched('team/runtime:v2', undefined)).toBe(false);
    expect(isSandboxRuntimeImageMatched('team/runtime:v2', 'team/runtime:v1')).toBe(false);
    expect(isSandboxRuntimeImageMatched('team/runtime:latest', 'team/runtime')).toBe(false);
  });

  it('reads legacy { repository, tag } persisted records compatibly', () => {
    expect(
      isSandboxRuntimeImageMatched('team/runtime:v2', { repository: 'team/runtime', tag: 'v2' })
    ).toBe(true);
    expect(
      isSandboxRuntimeImageMatched('registry.example.com:5000/team/runtime', {
        repository: 'registry.example.com:5000/team/runtime',
        tag: ''
      })
    ).toBe(true);
    expect(
      isSandboxRuntimeImageMatched('registry.example.com:5000/team/runtime:v2@sha256:abc', {
        repository: 'registry.example.com:5000/team/runtime',
        tag: 'v2@sha256:abc'
      })
    ).toBe(true);
    expect(
      isSandboxRuntimeImageMatched('registry.example.com:5000/team/runtime@sha256:abc', {
        repository: 'registry.example.com:5000/team/runtime',
        tag: '@sha256:abc'
      })
    ).toBe(true);
    expect(
      isSandboxRuntimeImageMatched('team/runtime:v2', { repository: 'team/runtime', tag: 'v1' })
    ).toBe(false);
    expect(isSandboxRuntimeImageMatched('team/runtime:v2', { repository: '', tag: 'v2' })).toBe(
      false
    );
  });
});
