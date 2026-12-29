import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import http from 'http';
import os from 'os';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { insertChatDoc } from '@test/utils/chatFixture';
import { insertChatItemDocs } from '@test/utils/chatItemFixture';
import { pushChatLog } from '@fastgpt/service/core/chat/pushChatLog';
import { serviceEnv } from '@fastgpt/service/env';

// 日志服务接入仍由 ENV 管理；仅移除测试中的 readonly，便于设置并恢复部署配置。
const mutableServiceEnv = serviceEnv as {
  -readonly [Key in keyof typeof serviceEnv]: (typeof serviceEnv)[Key];
};

const proxyEnvKeys = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy'
] as const;

/**
 * CHAT_LOG_URL 由部署方配置，常见部署为内网日志服务。
 * 打开 CHECK_INTERNAL_IP 后，聊天日志推送仍然必须可达，否则日志整体丢失。
 */
describe('pushChatLog 访问内网日志服务', () => {
  const originalEnv = {
    CHECK_INTERNAL_IP: getTestInstanceConfig().security.checkInternalIp,
    CHAT_LOG_URL: serviceEnv.CHAT_LOG_URL,
    CHAT_LOG_INTERVAL: serviceEnv.CHAT_LOG_INTERVAL,
    CHAT_LOG_SOURCE_ID_PREFIX: serviceEnv.CHAT_LOG_SOURCE_ID_PREFIX
  };
  const originalProxyEnv = proxyEnvKeys.map((key) => process.env[key]);

  afterEach(() => {
    Object.assign(getTestInstanceConfig().security, {
      checkInternalIp: originalEnv.CHECK_INTERNAL_IP
    });
    Object.assign(mutableServiceEnv, {
      CHAT_LOG_URL: originalEnv.CHAT_LOG_URL,
      CHAT_LOG_INTERVAL: originalEnv.CHAT_LOG_INTERVAL,
      CHAT_LOG_SOURCE_ID_PREFIX: originalEnv.CHAT_LOG_SOURCE_ID_PREFIX
    });
    proxyEnvKeys.forEach((key, index) => {
      const value = originalProxyEnv[index];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    });
  });

  it('CHECK_INTERNAL_IP=true 时仍然推送聊天日志到私网服务', async () => {
    proxyEnvKeys.forEach((key) => delete process.env[key]);

    // 取一个非 loopback 的本机地址：loopback/metadata 在开关关闭时也会被拦截，无法验证私网放行行为。
    const privateHost = Object.values(os.networkInterfaces())
      .flatMap((items) => items ?? [])
      .find((item) => item.family === 'IPv4' && !item.internal)?.address;
    if (!privateHost) return;

    const received: unknown[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ success: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Invalid test server address');
    }

    const appId = createEntityId();
    const chatId = 'push-chat-log-internal-chat';
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const itemBase = { teamId, tmbId, sourceType: ChatSourceTypeEnum.app, appId, chatId };
    const [humanItem, aiItem, aiLegacy] = await insertChatItemDocs([
      {
        ...itemBase,
        dataId: 'h1',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'question' } }]
      },
      {
        ...itemBase,
        dataId: 'ai1',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'answer' } }],
        durationSeconds: 2.5
      },
      {
        ...itemBase,
        dataId: 'ai-leg',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'legacy-answer' } }]
      }
    ]);
    await insertChatDoc({ ...itemBase, source: 'test', title: 'internal chat log' });
    const respRepo = resolveRepoInstance(ChatItemResponseRepoToken);
    await respRepo.createMany({
      items: [
        {
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId,
          chatItemDataId: 'ai-leg',
          data: {
            id: 'n1',
            nodeId: 'n1',
            moduleName: 'chat',
            moduleType: FlowNodeTypeEnum.chatNode,
            runningTime: 1.75
          }
        }
      ]
    });
    // 预热仓储模型与索引冷启动，避免首次查询计入 5s 推送等待超时。
    await Promise.all([
      injectRepo(ChatItemRepoToken).findLogPushItemById({ id: String(aiItem._id) }),
      injectRepo(ChatRepoToken).findLogPushBySourceChatId({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId
      })
    ]);

    const respListSpy = vi.spyOn(respRepo, 'listByChatItemDataIds');
    try {
      getTestInstanceConfig().security.checkInternalIp = true;
      mutableServiceEnv.CHAT_LOG_URL = `http://${privateHost}:${address.port}`;
      mutableServiceEnv.CHAT_LOG_INTERVAL = 10;
      mutableServiceEnv.CHAT_LOG_SOURCE_ID_PREFIX = 'test-';

      pushChatLog({
        chatId,
        chatItemIdHuman: String(humanItem._id),
        chatItemIdAi: String(aiItem._id),
        appId
      });
      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 5000 });
      expect(respListSpy).not.toHaveBeenCalled();
      expect(received[0]).toMatchObject({
        url: '/api/chat/push',
        body: {
          chatId,
          question: 'question',
          answer: 'answer',
          responseTime: 2500,
          sourceId: `test-${appId}`
        }
      });

      pushChatLog({
        chatId,
        chatItemIdHuman: String(humanItem._id),
        chatItemIdAi: String(aiLegacy._id),
        appId
      });
      await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 5000 });
      expect(respListSpy).toHaveBeenCalledTimes(1);
      expect(received[1]).toMatchObject({
        url: '/api/chat/push',
        body: { answer: 'legacy-answer', responseTime: 1750 }
      });
    } finally {
      respListSpy.mockRestore();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
