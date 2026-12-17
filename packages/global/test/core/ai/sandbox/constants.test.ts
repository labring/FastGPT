import { describe, it, expect } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  generateSandboxId,
  getSandboxLifecycleUncontrollableField,
  isSandboxLifecycleControllable
} from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

describe('generateSandboxId', () => {
  it('returns a stable prefixed ID for one logical identity', () => {
    const identity = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app1',
      userId: 'user1'
    };
    const id1 = generateSandboxId(identity);
    const id2 = generateSandboxId(identity);

    expect(id1).toBe(id2);
    expect(id1).toMatch(/^app-[0-9a-f]{16}$/);
    expect(
      generateSandboxId({
        ...identity,
        userId: 'user2'
      })
    ).not.toBe(id1);
    expect(
      generateSandboxId({
        ...identity,
        sourceId: 'app2'
      })
    ).not.toBe(id1);
  });

  it('normalizes the source prefix for provider-compatible resource names', () => {
    const sandboxId = generateSandboxId({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: 'skill1',
      userId: ChatSourceTypeEnum.skillEdit
    });

    expect(sandboxId).toMatch(/^skilledit-[0-9a-f]{16}$/);
    expect(sandboxId).toBe(sandboxId.toLowerCase());
  });
});

describe('isSandboxLifecycleControllable', () => {
  it('allows valid instances with omitted operation or omitted previousStatus', () => {
    const running = {
      status: 'running',
      sourceType: ChatSourceTypeEnum.app
    };
    const initialProvisioning = {
      status: 'provisioning',
      sourceType: ChatSourceTypeEnum.skillEdit,
      operation: { type: 'provision' }
    };
    const wakeProvisioning = {
      status: 'provisioning',
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      operation: { type: 'provision', previousStatus: 'stopped' }
    };

    for (const item of [running, initialProvisioning, wakeProvisioning]) {
      expect(getSandboxLifecycleUncontrollableField(item)).toBeNull();
      expect(isSandboxLifecycleControllable(item)).toBe(true);
    }
  });

  it('rejects single-field unknown mutations across status, sourceType, operation.type, and operation.previousStatus', () => {
    const cases = [
      {
        label: 'status',
        resource: { status: UNKNOWN_ENUM_VALUE, sourceType: ChatSourceTypeEnum.app },
        expectedIssue: 'status'
      },
      {
        label: 'sourceType',
        resource: { status: 'running', sourceType: UNKNOWN_ENUM_VALUE },
        expectedIssue: 'sourceType'
      },
      {
        label: 'operationType',
        resource: {
          status: 'provisioning',
          sourceType: ChatSourceTypeEnum.app,
          operation: { type: UNKNOWN_ENUM_VALUE }
        },
        expectedIssue: 'operationType'
      },
      {
        label: 'previousStatus',
        resource: {
          status: 'provisioning',
          sourceType: ChatSourceTypeEnum.app,
          operation: { type: 'provision', previousStatus: UNKNOWN_ENUM_VALUE }
        },
        expectedIssue: 'previousStatus'
      }
    ] as const;

    for (const item of cases) {
      expect(getSandboxLifecycleUncontrollableField(item.resource), item.label).toBe(
        item.expectedIssue
      );
      expect(isSandboxLifecycleControllable(item.resource), item.label).toBe(false);
    }
  });
});
