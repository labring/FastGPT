import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  canEnterEnterpriseAuthAmountStep,
  canManageEnterpriseAuth,
  canOpenEnterpriseAuthAmountStep,
  isEnterpriseAuthUnknownStatus,
  isEnterpriseAuthVerifiedStatus,
  shouldShowEnterpriseAuthContactBusinessModal,
  shouldShowEnterpriseAuthAmountError
} from '../../../../../src/pageComponents/account/team/EnterpriseAuth/utils';
import {
  TeamEnterpriseAuthStatusEnum,
  TeamEnterpriseAuthTaskStatusEnum
} from '@fastgpt/global/support/user/team/enterpriseAuth/constant';

describe('shouldShowEnterpriseAuthAmountError', () => {
  it('历史 amount_failed 任务重新进入时不展示金额错误', () => {
    expect(
      shouldShowEnterpriseAuthAmountError({
        taskStatus: TeamEnterpriseAuthTaskStatusEnum.amount_failed,
        showCurrentSubmitError: false
      })
    ).toBe(false);
  });

  it('本次提交失败后才展示金额错误', () => {
    expect(
      shouldShowEnterpriseAuthAmountError({
        taskStatus: TeamEnterpriseAuthTaskStatusEnum.amount_failed,
        showCurrentSubmitError: true
      })
    ).toBe(true);
  });

  it('非金额错误状态即使存在本次失败标记也不展示金额错误', () => {
    expect(
      shouldShowEnterpriseAuthAmountError({
        taskStatus: TeamEnterpriseAuthTaskStatusEnum.pending_amount,
        showCurrentSubmitError: true
      })
    ).toBe(false);
  });
});

describe('canManageEnterpriseAuth', () => {
  it('团队 owner 可以操作企业认证', () => {
    expect(
      canManageEnterpriseAuth({
        isTeamOwner: true,
        hasTeamManagePer: false
      })
    ).toBe(true);
  });

  it('团队管理员可以操作企业认证', () => {
    expect(
      canManageEnterpriseAuth({
        isTeamOwner: false,
        hasTeamManagePer: true
      })
    ).toBe(true);
  });

  it('普通成员不能操作企业认证', () => {
    expect(
      canManageEnterpriseAuth({
        isTeamOwner: false,
        hasTeamManagePer: false
      })
    ).toBe(false);
  });

  it('服务端明确返回不可管理时阻断操作', () => {
    expect(
      canManageEnterpriseAuth({
        statusCanManage: false,
        isTeamOwner: true,
        hasTeamManagePer: true
      })
    ).toBe(false);
  });
});

describe('shouldShowEnterpriseAuthContactBusinessModal', () => {
  it('认证次数耗尽且没有当前任务时提示联系商务', () => {
    expect(
      shouldShowEnterpriseAuthContactBusinessModal({
        hasRemainingAuthTimes: false,
        hasCurrentTask: false
      })
    ).toBe(true);
  });

  it('认证次数耗尽但仍有当前金额验证任务时允许继续任务', () => {
    expect(
      shouldShowEnterpriseAuthContactBusinessModal({
        hasRemainingAuthTimes: false,
        hasCurrentTask: true
      })
    ).toBe(false);
  });

  it('跨版本未知企业认证状态或任务状态均按 fail-closed 拦截', () => {
    expect(
      isEnterpriseAuthUnknownStatus({
        status: UNKNOWN_ENUM_VALUE,
        taskStatus: TeamEnterpriseAuthTaskStatusEnum.pending_amount
      })
    ).toBe(true);
    expect(
      isEnterpriseAuthUnknownStatus({
        status: TeamEnterpriseAuthStatusEnum.verifying,
        taskStatus: UNKNOWN_ENUM_VALUE
      })
    ).toBe(true);
    expect(
      isEnterpriseAuthUnknownStatus({
        status: TeamEnterpriseAuthStatusEnum.unverified
      })
    ).toBe(false);
    expect(canOpenEnterpriseAuthAmountStep(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(
      canEnterEnterpriseAuthAmountStep({
        status: UNKNOWN_ENUM_VALUE,
        taskStatus: TeamEnterpriseAuthTaskStatusEnum.pending_amount
      })
    ).toBe(false);
    expect(
      canEnterEnterpriseAuthAmountStep({
        status: TeamEnterpriseAuthStatusEnum.verifying,
        taskStatus: UNKNOWN_ENUM_VALUE
      })
    ).toBe(false);
    expect(
      canEnterEnterpriseAuthAmountStep({
        status: TeamEnterpriseAuthStatusEnum.verifying,
        taskStatus: TeamEnterpriseAuthTaskStatusEnum.pending_amount
      })
    ).toBe(true);
    expect(isEnterpriseAuthVerifiedStatus(TeamEnterpriseAuthStatusEnum.verified)).toBe(true);
    expect(isEnterpriseAuthVerifiedStatus(TeamEnterpriseAuthStatusEnum.verifying)).toBe(false);
    expect(isEnterpriseAuthVerifiedStatus(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(isEnterpriseAuthVerifiedStatus(undefined)).toBe(false);
    expect(
      shouldShowEnterpriseAuthAmountError({
        taskStatus: UNKNOWN_ENUM_VALUE,
        showCurrentSubmitError: true
      })
    ).toBe(false);
  });
});
