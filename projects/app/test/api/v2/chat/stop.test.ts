import { tryStartChatGenerationLease } from '@fastgpt/service/core/chat/generationLease';
import handler from '@/pages/api/v2/chat/stop';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import {
  ChatGenerateStatusEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type {
  StopV2ChatParams,
  StopV2ChatResponse
} from '@fastgpt/global/openapi/core/chat/controler/api';
import { insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { insertChatDoc } from '@test/utils/chatFixture';
import { setAgentRuntimeStop } from '@fastgpt/service/core/chat/stop';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@fastgpt/service/core/chat/stop', () => ({
  setAgentRuntimeStop: vi.fn()
}));

describe('v2 chat stop skill edit target', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let skillId: string;
  let chatId: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    testUser = await getUser(`skill-stop-${getNanoid(6)}`);
    const skill = await insertAgentSkillDoc({
      name: 'Stop Skill',
      source: AgentSkillSourceEnum.personal,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    skillId = String(skill._id);
    chatId = getNanoid();
  });

  it('should set workflow stop key with skill edit source target', async () => {
    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.skillEdit,
      appId: skillId,
      chatId,
      source: ChatSourceEnum.test
    });

    const res = await Call<StopV2ChatParams, any, StopV2ChatResponse>(handler, {
      auth: testUser,
      body: {
        skillId,
        chatId
      }
    });

    expect(res.code).toBe(200);
    expect(res.data).toEqual({
      success: true,
      completed: false,
      chatGenerateStatus: ChatGenerateStatusEnum.done
    });
    expect(vi.mocked(setAgentRuntimeStop)).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId,
      chatId
    });
  });

  it('should return immediately without waiting for a generating chat to finish', async () => {
    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.skillEdit,
      appId: skillId,
      chatId,
      source: ChatSourceEnum.test
    });

    const lease = await tryStartChatGenerationLease({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId,
      chatId,
      runId: 'run-stop-target'
    });
    try {
      const res = await Call<StopV2ChatParams, any, StopV2ChatResponse>(handler, {
        auth: testUser,
        body: {
          skillId,
          chatId
        }
      });

      expect(res.code).toBe(200);
      expect(res.data).toEqual({
        success: true,
        completed: false,
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      });
      expect(vi.mocked(setAgentRuntimeStop)).toHaveBeenCalledWith({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        chatId,
        runId: 'run-stop-target'
      });
    } finally {
      await lease?.release();
    }
  });

  it('should reject missing target and avoid setting stop key', async () => {
    const res = await Call<Partial<StopV2ChatParams>, any, StopV2ChatResponse>(handler, {
      auth: testUser,
      body: {
        chatId
      }
    });

    expect(res.code).not.toBe(200);
    expect(vi.mocked(setAgentRuntimeStop)).not.toHaveBeenCalled();
  });

  it('should reject request without auth and avoid setting stop key', async () => {
    const res = await Call<StopV2ChatParams, any, StopV2ChatResponse>(handler, {
      body: {
        skillId,
        chatId
      }
    });

    expect(res.code).not.toBe(200);
    expect(vi.mocked(setAgentRuntimeStop)).not.toHaveBeenCalled();
  });
});
