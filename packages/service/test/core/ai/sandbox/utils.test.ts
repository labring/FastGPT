import { describe, expect, it } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  getSandboxRuntimePaths,
  getSandboxSessionPathSegment,
  raceSandboxWithAbortSignal,
  resolveSandboxRuntimePath,
  sanitizeSandboxError
} from '@fastgpt/service/core/ai/sandbox/utils';

describe('sandbox runtime paths', () => {
  it('derives App, Workflow Builder session and Skill Edit workspace paths', () => {
    expect(
      getSandboxRuntimePaths({
        sourceType: ChatSourceTypeEnum.app,
        workDirectory: '/workspace/',
        chatId: 'chat-1'
      })
    ).toEqual({
      workspaceRoot: '/workspace',
      runtimeSkillsRoot: '/workspace/projects',
      sessionWorkDirectory: '/workspace/sessions/chat-1'
    });
    expect(
      getSandboxRuntimePaths({
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        workDirectory: '/workspace/',
        chatId: 'builder-chat-1'
      })
    ).toEqual({
      workspaceRoot: '/workspace',
      runtimeSkillsRoot: '/workspace/projects',
      sessionWorkDirectory: '/workspace/sessions/builder-chat-1'
    });
    expect(
      getSandboxRuntimePaths({
        sourceType: ChatSourceTypeEnum.skillEdit,
        workDirectory: '/workspace',
        chatId: 'edit-debug'
      })
    ).toEqual({
      workspaceRoot: '/workspace',
      runtimeSkillsRoot: '/workspace/projects',
      sessionWorkDirectory: '/workspace'
    });
  });

  it('anchors relative files to the session and permits workspace absolute paths explicitly', () => {
    const paths = {
      workspaceRoot: '/workspace',
      sessionWorkDirectory: '/workspace/sessions/chat-1'
    };

    expect(resolveSandboxRuntimePath({ path: 'src/index.ts', runtimePaths: paths })).toBe(
      '/workspace/sessions/chat-1/src/index.ts'
    );
    expect(
      resolveSandboxRuntimePath({
        path: '/workspace/projects/a/SKILL.md',
        runtimePaths: paths,
        options: {
          allowAbsolutePath: true
        }
      })
    ).toBe('/workspace/projects/a/SKILL.md');
    expect(() =>
      resolveSandboxRuntimePath({
        path: '/root/.fastgpt/skills/skill-creator/SKILL.md',
        runtimePaths: paths,
        options: {
          allowAbsolutePath: true
        }
      })
    ).toThrow('Sandbox path is outside workspace');
    expect(
      resolveSandboxRuntimePath({
        path: '/root/.fastgpt/skills/skill-creator/SKILL.md',
        runtimePaths: paths,
        options: {
          allowAbsolutePath: true,
          allowOutsideWorkspace: true
        }
      })
    ).toBe('/root/.fastgpt/skills/skill-creator/SKILL.md');
    expect(() =>
      resolveSandboxRuntimePath({ path: '../other-chat/file', runtimePaths: paths })
    ).toThrow('Path traversal detected');
  });

  it('encodes unusual Chat IDs into one stable path segment', () => {
    expect(getSandboxSessionPathSegment('chat/with spaces')).toBe('chat%2Fwith%20spaces');
    expect(getSandboxSessionPathSegment('.')).toMatch(/^chat-[0-9a-f]{40}$/);
  });

  it('redacts OpenSandbox API key, IDE Agent token headers, bearer tokens, and explicit secrets', () => {
    const sanitized = sanitizeSandboxError({
      error: new Error(
        'request failed with OPEN-SANDBOX-API-KEY: key-123 x-fastgpt-agent-token=agent-secret Bearer jwt-token secret-val'
      ),
      secrets: ['secret-val']
    });
    expect(sanitized).not.toContain('key-123');
    expect(sanitized).not.toContain('agent-secret');
    expect(sanitized).not.toContain('jwt-token');
    expect(sanitized).not.toContain('secret-val');
    expect(sanitized).toContain('OPEN-SANDBOX-API-KEY: ***');
    expect(sanitized).toContain('x-fastgpt-agent-token: ***');
    expect(sanitized).toContain('Bearer ***');
  });

  it('raceSandboxWithAbortSignal absorbs pre-aborted promise rejections without unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const controller = new AbortController();
      controller.abort(new Error('already aborted'));
      await expect(
        raceSandboxWithAbortSignal(Promise.reject(new Error('late sdk error')), controller.signal)
      ).rejects.toThrow('already aborted');
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
