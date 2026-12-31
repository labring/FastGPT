import { describe, expect, it } from 'vitest';
import { getAgentToolRuntimeStatus } from '@fastgpt/global/core/app/formEdit/utils';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';

describe('getAgentToolRuntimeStatus plugin compatibility', () => {
  it('returns incompatible when top-level or pluginData compatible is false', () => {
    expect(
      getAgentToolRuntimeStatus({
        inputs: [],
        compatible: false
      })
    ).toBe('incompatible');

    expect(
      getAgentToolRuntimeStatus({
        inputs: [],
        status: PluginStatusEnum.Normal,
        pluginData: { compatible: false }
      })
    ).toBe('incompatible');

    expect(
      getAgentToolRuntimeStatus({
        inputs: [],
        compatible: false,
        pluginData: { error: 'tool_missing' }
      })
    ).toBe('invalid');
  });
});
