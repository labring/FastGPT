import { describe, expect, it } from 'vitest';
import {
  getValidTeamMemberName,
  normalizeExternalTeamMemberName,
  normalizeTeamMemberName,
  TeamMemberNameSchema
} from '@fastgpt/global/support/user/team/memberName';
import type { TeamMemberName } from '@fastgpt/global/support/user/team/memberName';

describe('TeamMemberNameSchema', () => {
  it('trims and accepts names up to 20 characters', () => {
    expect(TeamMemberNameSchema.parse('  Alice  ')).toBe('Alice');
    expect(TeamMemberNameSchema.parse('a'.repeat(20))).toBe('a'.repeat(20));
  });

  it('rejects empty and overlong names', () => {
    expect(TeamMemberNameSchema.safeParse('   ').success).toBe(false);
    expect(TeamMemberNameSchema.safeParse('a'.repeat(21)).success).toBe(false);
  });

  it.each([null, undefined, ''])(
    'rejects an unset name %j in interactive updates',
    (memberName) => {
      expect(TeamMemberNameSchema.safeParse(memberName).success).toBe(false);
      expect(getValidTeamMemberName(memberName)).toBeUndefined();
    }
  );

  it('separates strict normalization from fallback validation', () => {
    expect(normalizeTeamMemberName(' Bob ')).toBe('Bob');
    expect(getValidTeamMemberName('')).toBeUndefined();
  });

  it('infers the member name type from the schema', () => {
    const name: TeamMemberName = TeamMemberNameSchema.parse('Alice');
    expect(name).toBe('Alice');
  });

  it('trims and surrogate-safely truncates external member names to 20 UTF-16 code units', () => {
    expect(normalizeExternalTeamMemberName('  Alice  ')).toBe('Alice');
    expect(normalizeExternalTeamMemberName(`  ${'a'.repeat(25)}  `)).toBe('a'.repeat(20));
    expect(normalizeExternalTeamMemberName(`${'a'.repeat(19)}😀b`)).toBe('a'.repeat(19));
    expect(normalizeExternalTeamMemberName('   ')).toBeUndefined();
    expect(normalizeExternalTeamMemberName(undefined)).toBeUndefined();
  });
});
