import { describe, expect, it } from 'vitest';
import {
  getWorkflowBuilderAttentionKeys,
  getWorkflowBuilderEntryAccess,
  getWorkflowBuilderEntryVisualState,
  getWorkflowBuilderInitialState,
  getWorkflowBuilderPendingInteractiveKey,
  getWorkflowBuilderWatchChatId,
  hasUnseenWorkflowBuilderAttention,
  isWorkflowBuilderVersionGenerating
} from '@/pageComponents/app/detail/WorkflowComponents/WorkflowBuilder/uiState';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type {
  ClientInteractiveCard,
  InteractiveCardStatus
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { ChatItemObjItemType } from '@fastgpt/global/core/chat/type';

/** 复用完整预览协议，状态场景仅改变预览 ID、interruptId 和状态。 */
const createPreviewInteractive = (
  previewId = 'preview-1',
  status: InteractiveCardStatus = 'pending'
): Extract<ClientInteractiveCard, { type: 'workflowBuilderPreview' }> => ({
  type: 'workflowBuilderPreview',
  interruptId: `int-${previewId}`,
  continuationMode: 'query',
  status,
  params: {
    toolCallId: previewId,
    arguments: JSON.stringify({
      title: '方案预览',
      mermaid: 'flowchart LR\nA --> B',
      sections: [{ title: 'Goal', content: 'Build the workflow' }]
    })
  }
});

describe('getWorkflowBuilderWatchChatId', () => {
  it('从单值或数组路由参数中读取旁观会话 ID，并忽略空值', () => {
    expect(getWorkflowBuilderWatchChatId('chat-1')).toBe('chat-1');
    expect(getWorkflowBuilderWatchChatId(['chat-2', 'chat-3'])).toBe('chat-2');
    expect(getWorkflowBuilderWatchChatId('   ')).toBeUndefined();
    expect(getWorkflowBuilderWatchChatId()).toBeUndefined();
  });
});

describe('getWorkflowBuilderEntryAccess', () => {
  it('keeps an upgrade entry for editable community apps', () => {
    expect(
      getWorkflowBuilderEntryAccess({
        systemInitialized: true,
        isPlus: false,
        showAgentSandbox: false,
        canEdit: true
      })
    ).toBe('upgrade');
  });

  it('hides the entry without write permission', () => {
    expect(
      getWorkflowBuilderEntryAccess({
        systemInitialized: true,
        isPlus: false,
        showAgentSandbox: false,
        canEdit: false
      })
    ).toBe('hidden');
  });

  it('hides the entry until the system edition has been initialized', () => {
    expect(
      getWorkflowBuilderEntryAccess({
        systemInitialized: false,
        isPlus: false,
        showAgentSandbox: false,
        canEdit: true
      })
    ).toBe('hidden');
  });

  it('hides the commercial entry when Sandbox is not configured', () => {
    expect(
      getWorkflowBuilderEntryAccess({
        systemInitialized: true,
        isPlus: true,
        showAgentSandbox: false,
        canEdit: true
      })
    ).toBe('hidden');
  });

  it('enables the commercial entry when Sandbox is configured', () => {
    expect(
      getWorkflowBuilderEntryAccess({
        systemInitialized: true,
        isPlus: true,
        showAgentSandbox: true,
        canEdit: true
      })
    ).toBe('enabled');
  });
});

describe('getWorkflowBuilderInitialState', () => {
  it('falls back to system config for editable apps when Builder is unavailable', () => {
    expect(
      getWorkflowBuilderInitialState({
        canEdit: true,
        entryAccess: 'hidden',
        shouldAutoOpen: true,
        hasCompletedSystemConfigFirstEntryGuide: true,
        hasCompletedWorkflowBuilderFirstEntryGuide: false
      })
    ).toEqual({
      activeLeftPanel: 'systemConfig',
      shouldCompleteSystemConfigFirstEntryGuide: false,
      shouldFocusWorkflowBuilder: false
    });
  });

  it('preserves the first-entry system config behavior when Builder is unavailable', () => {
    expect(
      getWorkflowBuilderInitialState({
        canEdit: true,
        entryAccess: 'hidden',
        shouldAutoOpen: false,
        hasCompletedSystemConfigFirstEntryGuide: false,
        hasCompletedWorkflowBuilderFirstEntryGuide: false
      })
    ).toEqual({
      activeLeftPanel: 'systemConfig',
      shouldCompleteSystemConfigFirstEntryGuide: true,
      shouldFocusWorkflowBuilder: false
    });
  });

  it('does not open an editing panel without write permission', () => {
    expect(
      getWorkflowBuilderInitialState({
        canEdit: false,
        entryAccess: 'hidden',
        shouldAutoOpen: true,
        hasCompletedSystemConfigFirstEntryGuide: false,
        hasCompletedWorkflowBuilderFirstEntryGuide: false
      })
    ).toEqual({
      shouldCompleteSystemConfigFirstEntryGuide: false,
      shouldFocusWorkflowBuilder: false
    });
  });

  it('keeps the two-step guide for editable community apps', () => {
    expect(
      getWorkflowBuilderInitialState({
        canEdit: true,
        entryAccess: 'upgrade',
        shouldAutoOpen: true,
        hasCompletedSystemConfigFirstEntryGuide: true,
        hasCompletedWorkflowBuilderFirstEntryGuide: false
      })
    ).toEqual({
      guideStep: 'systemConfig',
      shouldCompleteSystemConfigFirstEntryGuide: false,
      shouldFocusWorkflowBuilder: false
    });
  });

  it('waits for an explicit upgrade click after the community guide is completed', () => {
    expect(
      getWorkflowBuilderInitialState({
        canEdit: true,
        entryAccess: 'upgrade',
        shouldAutoOpen: true,
        hasCompletedSystemConfigFirstEntryGuide: true,
        hasCompletedWorkflowBuilderFirstEntryGuide: true
      })
    ).toEqual({
      activeLeftPanel: undefined,
      shouldCompleteSystemConfigFirstEntryGuide: false,
      shouldFocusWorkflowBuilder: false
    });
  });

  it('keeps the two-step guide when Builder is available for the first time', () => {
    expect(
      getWorkflowBuilderInitialState({
        canEdit: true,
        entryAccess: 'enabled',
        shouldAutoOpen: true,
        hasCompletedSystemConfigFirstEntryGuide: true,
        hasCompletedWorkflowBuilderFirstEntryGuide: false
      })
    ).toEqual({
      guideStep: 'systemConfig',
      shouldCompleteSystemConfigFirstEntryGuide: false,
      shouldFocusWorkflowBuilder: false
    });
  });

  it('opens and focuses Builder when its guide has already been completed', () => {
    expect(
      getWorkflowBuilderInitialState({
        canEdit: true,
        entryAccess: 'enabled',
        shouldAutoOpen: true,
        hasCompletedSystemConfigFirstEntryGuide: true,
        hasCompletedWorkflowBuilderFirstEntryGuide: true
      })
    ).toEqual({
      activeLeftPanel: 'workflowBuilder',
      shouldCompleteSystemConfigFirstEntryGuide: false,
      shouldFocusWorkflowBuilder: true
    });
  });
});

describe('getWorkflowBuilderEntryVisualState', () => {
  it('allows the attention dot to overlap the generating halo', () => {
    expect(
      getWorkflowBuilderEntryVisualState({
        isChatGenerating: true,
        hasPendingAttention: true
      })
    ).toEqual({
      showGeneratingHalo: true,
      showAttentionDot: true
    });
  });

  it('hides the halo as soon as the Workflow Builder chat stops generating', () => {
    expect(
      getWorkflowBuilderEntryVisualState({
        isChatGenerating: false,
        hasPendingAttention: true
      })
    ).toEqual({
      showGeneratingHalo: false,
      showAttentionDot: true
    });
  });
});

describe('getWorkflowBuilderAttentionKeys', () => {
  it('shows attention only for unseen ask or pending-version keys', () => {
    const attentionKeys = getWorkflowBuilderAttentionKeys({
      pendingInteractiveKey: 'interactive:response-1:0',
      pendingVersionChecksum: 'checksum-1'
    });

    expect(attentionKeys).toEqual(['interactive:response-1:0', 'version:checksum-1']);
    expect(
      hasUnseenWorkflowBuilderAttention({ attentionKeys, acknowledgedAttentionKeys: [] })
    ).toBe(true);
    expect(
      hasUnseenWorkflowBuilderAttention({
        attentionKeys,
        acknowledgedAttentionKeys: attentionKeys
      })
    ).toBe(false);
  });
});

describe('getWorkflowBuilderPendingInteractiveKey', () => {
  it('uses interruptId as a stable ask attention key and ignores expired/cancelled cards', () => {
    const pendingPreview: Extract<ChatItemObjItemType, { obj: ChatRoleEnum.AI }> & {
      dataId: string;
    } = {
      dataId: 'response-1',
      obj: ChatRoleEnum.AI,
      value: [
        {
          interactive: createPreviewInteractive()
        }
      ]
    };

    expect(getWorkflowBuilderPendingInteractiveKey([pendingPreview])).toBe(
      'interactive:response-1:workflowBuilderPreview:int-preview-1'
    );
    expect(
      getWorkflowBuilderPendingInteractiveKey([pendingPreview], { isBuildingWorkflow: true })
    ).toBeUndefined();

    for (const status of ['expired', 'cancelled', 'submitted'] as const) {
      expect(
        getWorkflowBuilderPendingInteractiveKey([
          {
            ...pendingPreview,
            value: [{ interactive: createPreviewInteractive('preview-1', status) }]
          }
        ])
      ).toBeUndefined();
    }
  });
});

describe('isWorkflowBuilderVersionGenerating', () => {
  it('restores confirmed progress from the adjacent Human and stops it for an archived version', () => {
    const interactive = createPreviewInteractive();
    const record = {
      obj: ChatRoleEnum.AI,
      dataId: 'preview',
      value: [{ interactive }]
    } as ChatItemObjItemType & { dataId: string };
    const answer: ChatItemObjItemType & { dataId: string } = {
      obj: ChatRoleEnum.Human,
      dataId: 'answer',
      value: [
        {
          select: {
            type: 'workflowBuilderPreview',
            action: 'confirm'
          }
        }
      ]
    };
    expect(getWorkflowBuilderPendingInteractiveKey([record, answer])).toBeUndefined();
    expect(
      isWorkflowBuilderVersionGenerating({ chatRecords: [record, answer], isChatGenerating: true })
    ).toBe(true);
    const delivered: ChatItemObjItemType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          workflowBuilderVersion: {
            versionNo: 1,
            name: 'Version',
            filename: 'workflow.json',
            checksum: 'checksum',
            generatedAt: '2026-10-23T00:00:00.000Z'
          }
        }
      ]
    };
    expect(
      isWorkflowBuilderVersionGenerating({
        chatRecords: [record, answer, delivered],
        isChatGenerating: true
      })
    ).toBe(false);
    expect(interactive.params).not.toHaveProperty('decision');
  });

  it.each([
    { action: 'confirm' as const, expected: true },
    { action: 'cancel' as const, expected: false },
    { action: 'revise' as const, expected: false }
  ])('reads the adjacent Human action: $action', ({ action, expected }) => {
    const preview: ChatItemObjItemType = {
      obj: ChatRoleEnum.AI,
      value: [{ interactive: createPreviewInteractive() }]
    };
    const answer: ChatItemObjItemType = {
      obj: ChatRoleEnum.Human,
      value: [
        {
          select:
            action === 'revise'
              ? { type: 'workflowBuilderPreview', action, reviseText: 'Add review' }
              : { type: 'workflowBuilderPreview', action }
        }
      ]
    };
    expect(
      isWorkflowBuilderVersionGenerating({ chatRecords: [preview, answer], isChatGenerating: true })
    ).toBe(expected);
    expect(
      isWorkflowBuilderVersionGenerating({ chatRecords: [answer], isChatGenerating: true })
    ).toBe(false);
  });

  it('identifies the version-building substage after Mermaid confirmation', () => {
    const preview = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          interactive: createPreviewInteractive('preview-1')
        }
      ]
    } as ChatItemObjItemType;
    const confirmation: ChatItemObjItemType = {
      obj: ChatRoleEnum.Human,
      value: [
        {
          select: {
            type: 'workflowBuilderPreview',
            action: 'confirm'
          }
        }
      ]
    };
    const version = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          workflowBuilderVersion: {
            versionNo: 1,
            name: 'Version 1',
            filename: 'version-1.json',
            generatedAt: '2026-08-12T10:00:00.000Z',
            checksum: 'checksum-1',
            s3Key: 'workflow-builder/version-1.json'
          }
        }
      ]
    } as ChatItemObjItemType;
    const nextPendingPreview = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          interactive: createPreviewInteractive('preview-2')
        }
      ]
    } as ChatItemObjItemType;

    expect(isWorkflowBuilderVersionGenerating({ chatRecords: [], isChatGenerating: true })).toBe(
      false
    );
    expect(
      isWorkflowBuilderVersionGenerating({
        chatRecords: [preview, confirmation],
        isChatGenerating: true
      })
    ).toBe(true);
    expect(
      isWorkflowBuilderVersionGenerating({
        chatRecords: [preview, confirmation, version],
        isChatGenerating: true
      })
    ).toBe(false);
    expect(
      isWorkflowBuilderVersionGenerating({
        chatRecords: [preview, confirmation],
        isChatGenerating: false
      })
    ).toBe(false);
    expect(
      isWorkflowBuilderVersionGenerating({
        chatRecords: [],
        isChatGenerating: true,
        wasBuildingWorkflow: true
      })
    ).toBe(true);
    expect(
      isWorkflowBuilderVersionGenerating({
        chatRecords: [version],
        isChatGenerating: true,
        wasBuildingWorkflow: true
      })
    ).toBe(false);
    expect(
      isWorkflowBuilderVersionGenerating({
        chatRecords: [preview, version, nextPendingPreview],
        isChatGenerating: true,
        wasBuildingWorkflow: true
      })
    ).toBe(true);
    expect(
      isWorkflowBuilderVersionGenerating({
        chatRecords: [],
        isChatGenerating: false,
        wasBuildingWorkflow: true
      })
    ).toBe(false);
  });
});
