import { describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import { updateInteractiveChat } from '@fastgpt/service/core/chat/saveChat';
import { chatCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { insertChatDoc } from '@test/utils/chatFixture';
import { findOneChatItemDoc, insertChatItemDoc } from '@test/utils/chatItemFixture';

describe('saveChat orphan pending interactive expiry', () => {
  it('expires remaining pending cards on non-stopped updateInteractiveChat when checkpoint is deleted without next suspend', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();
    const chatId = `orphan-expire-${createEntityId()}`;
    const dataId = `ai-${createEntityId()}`;

    await insertChatDoc({
      chatId,
      teamId,
      tmbId,
      appId,
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online
    });

    const entryA: PendingInterruptEntry = {
      interruptId: 'int-answered',
      scopePath: 'root/selectA',
      priority: 1,
      rootEntryNodeId: 'selectA',
      sourceNodeId: 'selectA',
      prompt: {
        type: 'userSelect',
        params: { description: 'A', userSelectOptions: [{ key: 'a', value: 'A' }] }
      }
    };
    const entryB: PendingInterruptEntry = {
      interruptId: 'int-sibling-abandoned',
      scopePath: 'root/selectB',
      priority: 1,
      rootEntryNodeId: 'selectB',
      sourceNodeId: 'selectB',
      prompt: {
        type: 'userSelect',
        params: { description: 'B', userSelectOptions: [{ key: 'b', value: 'B' }] }
      }
    };

    const activeCheckpoint = await chatCheckpointService.saveSuspendedCheckpoint({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      aiChatItemDataId: dataId,
      scopes: {},
      pendingInterrupts: [entryA, entryB]
    });

    await insertChatItemDoc({
      teamId,
      tmbId,
      appId,
      sourceType: ChatSourceTypeEnum.app,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI,
      value: [
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'int-answered',
            status: 'pending',
            params: { description: 'A', userSelectOptions: [{ key: 'a', value: 'A' }] }
          }
        },
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'int-sibling-abandoned',
            status: 'pending',
            params: { description: 'B', userSelectOptions: [{ key: 'b', value: 'B' }] }
          }
        }
      ]
    });

    await updateInteractiveChat({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      teamId,
      tmbId,
      nodes: [],
      appChatConfig: {},
      variables: {},
      source: ChatSourceEnum.online,
      userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'A' } }] },
      aiContent: {
        obj: ChatRoleEnum.AI,
        dataId,
        value: [{ text: { content: 'Finished with branch error' } }]
      },
      durationSeconds: 1,
      stopped: false,
      activeCheckpoint,
      answeringInterrupt: entryA,
      answeringInterrupts: [{ entry: entryA, payload: 'A', isStructuredAnswer: true }]
    });

    const updated = await findOneChatItemDoc({
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI
    });
    expect(updated?.obj).toBe(ChatRoleEnum.AI);
    if (!updated || updated.obj !== ChatRoleEnum.AI) {
      throw new Error('Expected AI chat item document');
    }
    const cards = updated.value.flatMap((v) => (v.interactive ? [v.interactive] : []));

    expect(cards.find((c) => c.interruptId === 'int-answered')?.status).toBe('submitted');
    expect(cards.find((c) => c.interruptId === 'int-sibling-abandoned')?.status).toBe('expired');
    expect(
      await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId
      })
    ).toBeNull();
  });
});
