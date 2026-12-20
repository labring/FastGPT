import { describe, expect, it } from 'vitest';
import { ReasoningEffortLevelReadSchema } from '@fastgpt/global/core/ai/model/schema';
import {
  AppFormEditFormV1ReadSchema,
  AppFormEditFormV1TypeSchema
} from '@fastgpt/global/core/app/formEdit/type';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';

describe('AppFormEditFormV1 reasoningEffort boundaries', () => {
  it('preserves valid reasoningEffort, null, and undefined while degrading unknown values on read', () => {
    expect(ReasoningEffortLevelReadSchema.parse('medium')).toBe('medium');
    expect(ReasoningEffortLevelReadSchema.parse('none')).toBe('none');
    expect(ReasoningEffortLevelReadSchema.parse(null)).toBeNull();
    expect(ReasoningEffortLevelReadSchema.parse(undefined)).toBeUndefined();
    for (const invalid of ['max', '', 123, {}]) {
      expect(ReasoningEffortLevelReadSchema.parse(invalid)).toBeUndefined();
    }
  });

  it('rejects unknown reasoningEffort on write schema while keeping null/undefined semantics', () => {
    const base = getDefaultAppForm();

    expect(
      AppFormEditFormV1TypeSchema.parse({
        ...base,
        aiSettings: { ...base.aiSettings, aiChatReasoningEffort: 'high' }
      }).aiSettings.aiChatReasoningEffort
    ).toBe('high');
    expect(
      AppFormEditFormV1TypeSchema.parse({
        ...base,
        aiSettings: { ...base.aiSettings, aiChatReasoningEffort: null }
      }).aiSettings.aiChatReasoningEffort
    ).toBeNull();
    expect(
      AppFormEditFormV1TypeSchema.parse({
        ...base,
        aiSettings: { ...base.aiSettings, aiChatReasoningEffort: undefined }
      }).aiSettings.aiChatReasoningEffort
    ).toBeUndefined();

    for (const invalid of ['max', 'unknown', '']) {
      expect(
        AppFormEditFormV1TypeSchema.safeParse({
          ...base,
          aiSettings: { ...base.aiSettings, aiChatReasoningEffort: invalid }
        }).success
      ).toBe(false);
    }
  });

  it('degrades unknown reasoningEffort to undefined on AppFormEditFormV1ReadSchema without breaking form read', () => {
    const base = getDefaultAppForm();

    expect(
      AppFormEditFormV1ReadSchema.parse({
        ...base,
        aiSettings: { ...base.aiSettings, aiChatReasoningEffort: 'max' }
      }).aiSettings.aiChatReasoningEffort
    ).toBeUndefined();
    expect(
      AppFormEditFormV1ReadSchema.parse({
        ...base,
        aiSettings: { ...base.aiSettings, aiChatReasoningEffort: null }
      }).aiSettings.aiChatReasoningEffort
    ).toBeNull();
    expect(
      AppFormEditFormV1ReadSchema.parse({
        ...base,
        aiSettings: { ...base.aiSettings, aiChatReasoningEffort: 'xhigh' }
      }).aiSettings.aiChatReasoningEffort
    ).toBe('xhigh');
  });
});
