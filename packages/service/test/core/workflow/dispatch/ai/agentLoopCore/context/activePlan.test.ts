import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { compactAssistantPlanSnapshots } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { AIChatItemValueItemType, ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { readAgentLoopCoreActivePlan } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/context/activePlan';
import { describe, expect, it } from 'vitest';

const createPlanHistory = (
  plan: {
    planId: string;
    name: string;
    steps: Array<{
      id: string;
      name: string;
      status: 'pending' | 'in_progress' | 'done' | 'blocked' | 'skipped';
    }>;
  } | null
): ChatItemMiniType => ({
  obj: ChatRoleEnum.AI,
  value: [{ plan }]
});

describe('readAgentLoopCoreActivePlan', () => {
  it('returns the latest unfinished plan from history', () => {
    const histories = [
      createPlanHistory({
        planId: 'plan_1',
        name: 'Old plan',
        steps: [{ id: 'step_1', name: 'Old step', status: 'blocked' }]
      }),
      createPlanHistory({
        planId: 'plan_2',
        name: 'Current plan',
        steps: [{ id: 'step_2', name: 'Continue', status: 'in_progress' }]
      })
    ];

    expect(readAgentLoopCoreActivePlan({ histories })).toMatchObject({
      planId: 'plan_2'
    });
  });

  it('treats null as a terminal marker', () => {
    const histories = [
      createPlanHistory({
        planId: 'plan_1',
        name: 'Old unfinished plan',
        steps: [{ id: 'step_1', name: 'Continue', status: 'in_progress' }]
      }),
      createPlanHistory(null)
    ];

    expect(readAgentLoopCoreActivePlan({ histories })).toBeUndefined();
  });

  it('stops at a completed plan without restoring an older plan', () => {
    const histories = [
      createPlanHistory({
        planId: 'plan_1',
        name: 'Old unfinished plan',
        steps: [{ id: 'step_1', name: 'Continue', status: 'pending' }]
      }),
      createPlanHistory({
        planId: 'plan_1',
        name: 'Completed plan',
        steps: [{ id: 'step_1', name: 'Continue', status: 'done' }]
      })
    ];

    expect(readAgentLoopCoreActivePlan({ histories })).toBeUndefined();
    expect(
      readAgentLoopCoreActivePlan({
        histories: [
          {
            obj: ChatRoleEnum.AI,
            value: [...histories[0].value, ...histories[1].value, { text: { content: 'summary' } }]
          }
        ]
      })
    ).toBeUndefined();

    // 交错多计划经 compactAssistantPlanSnapshots 锚定后，逆序恢复语义与压缩前一致
    const mk = (id: string, status: 'in_progress' | 'done', name = id) => ({
      plan: { planId: id, name, steps: [{ id: `${id}_1`, name: 's', status }] }
    });
    const planAV2 = mk('plan_a', 'in_progress', 'plan_a_v2');
    const read = (value: AIChatItemValueItemType[]) =>
      readAgentLoopCoreActivePlan({ histories: [{ obj: ChatRoleEnum.AI, value }] });
    for (const [raw, expected] of [
      [[mk('plan_a', 'in_progress'), mk('plan_b', 'in_progress'), mk('plan_a', 'done')], undefined],
      [[mk('plan_a', 'in_progress'), mk('plan_b', 'done'), planAV2], planAV2.plan]
    ] as const) {
      expect(read([...raw])).toEqual(expected);
      expect(read(compactAssistantPlanSnapshots([...raw]))).toEqual(expected);
    }
  });

  it('ignores child display plans after a parent terminal marker', () => {
    const histories: ChatItemMiniType[] = [
      createPlanHistory(null),
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            displayOnly: true,
            plan: {
              planId: 'child',
              name: 'Child',
              steps: [{ id: 'child-step', name: 'Work', status: 'pending' }]
            }
          }
        ]
      }
    ];
    expect(readAgentLoopCoreActivePlan({ histories })).toBeUndefined();
  });

  it('ignores agentPlanUpdate and undefined plan placeholders when reading runtime state', () => {
    const histories: ChatItemMiniType[] = [
      createPlanHistory({
        planId: 'plan_1',
        name: 'Runtime plan',
        steps: [{ id: 'step_1', name: 'Continue', status: 'in_progress' }]
      }),
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            agentPlanUpdate: {
              id: 'call_update',
              functionName: 'update_plan',
              params: '{}',
              response: 'updated'
            }
          },
          { plan: undefined, text: { content: 'follow-up' } }
        ]
      }
    ];

    expect(readAgentLoopCoreActivePlan({ histories })).toMatchObject({
      planId: 'plan_1'
    });
  });

  it('fails closed and returns undefined when the latest plan contains an unknown step status', () => {
    const histories: ChatItemMiniType[] = [
      createPlanHistory({
        planId: 'plan_old',
        name: 'Older unfinished plan',
        steps: [{ id: 'step_old', name: 'Old work', status: 'in_progress' }]
      }),
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            plan: {
              planId: 'plan_future',
              name: 'Future plan',
              steps: [
                { id: 'step_1', name: 'Running', status: 'in_progress' },
                { id: 'step_2', name: 'Future status', status: UNKNOWN_ENUM_VALUE }
              ]
            }
          }
        ]
      }
    ];

    // 即使存在更早未完成计划或同计划内有 in_progress 步骤，遇到未知状态必须 fail-closed 停止恢复
    expect(readAgentLoopCoreActivePlan({ histories })).toBeUndefined();
  });
});
