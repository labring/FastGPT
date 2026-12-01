import { vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import type { PreparedSandboxRuntime } from '@fastgpt/service/core/ai/sandbox/application/runtime/type';
import { SandboxInstanceStatusEnum } from '@fastgpt/service/core/ai/sandbox/constants';
import { OpenSandboxClient } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox';
import { SANDBOX_PROVIDER } from '@fastgpt/service/core/ai/sandbox/type';

export const createTestOpenSandbox = (remoteSandboxId: string, sessionId = 'sb-test') => {
  const client = new OpenSandboxClient({
    apiKey: 'test',
    baseUrl: 'http://127.0.0.1:8080',
    sessionId,
    remoteSandboxId
  });
  const close = vi.spyOn(client, 'close').mockResolvedValue(undefined);
  return { client, close };
};

export const createTestSandboxPair = (initialId = 'r-1', recoveredId = 'r-2') => {
  const query = {
    sandboxId: `sb-${initialId}`,
    sourceType: ChatSourceTypeEnum.app,
    sourceId: 'app-1',
    userId: 'user-1',
    chatId: 'chat-1'
  };
  const mkRuntime = (id: string) => {
    const { client, close } = createTestOpenSandbox(id, query.sandboxId);
    const runtime: PreparedSandboxRuntime = {
      resource: {
        _id: `doc-${id}`,
        ...query,
        provider: SANDBOX_PROVIDER,
        status: SandboxInstanceStatusEnum.running,
        lastActiveAt: new Date(),
        teamId: 'team-1',
        instanceId: id
      },
      opensandbox: client
    };
    return { client, close, runtime };
  };
  const [initial, recovered] = [mkRuntime(initialId), mkRuntime(recoveredId)];
  let current = initial.runtime;
  const prepare = vi.fn(
    async (_conn: PreparedSandboxRuntime, opts?: { verifyHealth?: boolean }) =>
      (current = opts?.verifyHealth ? recovered.runtime : current)
  );
  return {
    sandboxClient: new SandboxClient({ query, runtime: initial.runtime, prepare }),
    initial,
    recovered,
    prepare
  };
};
