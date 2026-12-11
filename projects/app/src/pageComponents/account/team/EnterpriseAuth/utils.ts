import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  TeamEnterpriseAuthStatusEnum,
  TeamEnterpriseAuthTaskStatusEnum,
  type TeamEnterpriseAuthStatusReadType,
  type TeamEnterpriseAuthTaskStatusReadType
} from '@fastgpt/global/support/user/team/enterpriseAuth/constant';

export const enterpriseAuthContactBusinessUrl =
  'https://fastgpt.cn/zh/contact?source=cloud-app&utm_source=app&utm_medium=referral&utm_campaign=enterprise_auth&utm_content=contact_business';

/** 判断企业认证主状态或任务状态是否为跨版本未知值；未知态必须 fail-closed 禁用发起/续办入口。 */
export const isEnterpriseAuthUnknownStatus = ({
  status,
  taskStatus
}: {
  status?: TeamEnterpriseAuthStatusReadType;
  taskStatus?: TeamEnterpriseAuthTaskStatusReadType;
}) => status === UNKNOWN_ENUM_VALUE || taskStatus === UNKNOWN_ENUM_VALUE;

/**
 * 判断金额输入框下方是否展示“金额错误”。
 *
 * amount_failed 是持久化任务状态，表示这次认证任务历史上曾填错金额；
 * 只有本次弹窗内再次提交失败后，才把它转成输入框错误提示，避免退出重进仍显示旧错误。
 */
export const shouldShowEnterpriseAuthAmountError = ({
  taskStatus,
  showCurrentSubmitError
}: {
  taskStatus?: TeamEnterpriseAuthTaskStatusReadType;
  showCurrentSubmitError: boolean;
}) => taskStatus === TeamEnterpriseAuthTaskStatusEnum.amount_failed && showCurrentSubmitError;

/**
 * 只有金额验证阶段能打开金额确认弹窗，也是金额提交与任务重置的唯二可操作状态。
 * starting/granting 或未知跨版本任务状态一律 fail-closed 禁止写入。
 */
export const canOpenEnterpriseAuthAmountStep = (
  taskStatus?: TeamEnterpriseAuthTaskStatusReadType
) =>
  taskStatus === TeamEnterpriseAuthTaskStatusEnum.pending_amount ||
  taskStatus === TeamEnterpriseAuthTaskStatusEnum.amount_failed;

/** 判断摘要或发起响应是否可进入金额确认页：主状态或任务状态任一未知均 fail-closed 拦截。 */
export const canEnterEnterpriseAuthAmountStep = ({
  status,
  taskStatus
}: {
  status?: TeamEnterpriseAuthStatusReadType;
  taskStatus?: TeamEnterpriseAuthTaskStatusReadType;
}) =>
  !isEnterpriseAuthUnknownStatus({ status, taskStatus }) &&
  canOpenEnterpriseAuthAmountStep(taskStatus);

/** 只有服务端明确返回 `verified` 时才视为认证成功，避免未知返回态误弹成功提示。 */
export const isEnterpriseAuthVerifiedStatus = (status?: TeamEnterpriseAuthStatusReadType) =>
  status === TeamEnterpriseAuthStatusEnum.verified;

/**
 * 判断企业认证入口是否应该转为商务咨询弹窗。
 *
 * 次数耗尽但仍有金额验证任务时，用户需要继续完成当前任务；只有没有可继续任务时，
 * 才在入口按钮处直接提示联系商务。
 */
export const shouldShowEnterpriseAuthContactBusinessModal = ({
  hasRemainingAuthTimes,
  hasCurrentTask
}: {
  hasRemainingAuthTimes?: boolean;
  hasCurrentTask: boolean;
}) => hasRemainingAuthTimes === false && !hasCurrentTask;

/**
 * 判断当前成员是否可以发起或继续企业认证。
 *
 * 团队 owner 和团队管理员才有企业认证操作入口；statusCanManage 来自服务端状态接口，
 * 用于在服务端明确拒绝时兜底收紧权限，同时兼容旧接口未返回该字段的场景。
 */
export const canManageEnterpriseAuth = ({
  statusCanManage,
  isTeamOwner,
  hasTeamManagePer
}: {
  statusCanManage?: boolean;
  isTeamOwner?: boolean;
  hasTeamManagePer?: boolean;
}) => (!!isTeamOwner || !!hasTeamManagePer) && statusCanManage !== false;
