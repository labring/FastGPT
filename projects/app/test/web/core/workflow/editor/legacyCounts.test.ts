import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { t } from 'i18next';
import { describe, expect, it } from 'vitest';
import { hydrateRuntime, serializeRuntime } from '@/web/core/workflow/editor/codec';

describe('legacy parallel counts in the workflow editor', () => {
  it.each([
    { selection: {}, expected: 42 },
    { selection: { selectedTypeIndex: 0 }, expected: 42 },
    { selection: { selectedType: 'reference' }, expected: '42' },
    { selection: { selectedTypeIndex: 2 }, expected: '42' },
    { selection: { selectedType: 'numberInput' }, expected: '42' }
  ])(
    'keeps parallel count types stable through materialization and save %o',
    ({ selection, expected }) => {
      const key = NodeInputKeyEnum.parallelRunMaxConcurrency;
      const input = {
        nodes: [
          {
            nodeId: 'parallel',
            flowNodeType: FlowNodeTypeEnum.parallelRun,
            inputs: [
              {
                key,
                renderTypeList: ['numberInput'],
                valueType: 'number',
                canAgentGenerated: false,
                ...selection,
                value: '42'
              }
            ]
          }
        ],
        edges: []
      };
      const saved = serializeRuntime(hydrateRuntime({ input, t }));
      const reopened = hydrateRuntime({ input: saved, t });
      expect(saved.nodes[0].inputs.find((field) => field.key === key)?.value).toBe(expected);
      expect(reopened.getNode('parallel')?.inputs.find((field) => field.key === key)?.value).toBe(
        expected
      );
    }
  );
});
