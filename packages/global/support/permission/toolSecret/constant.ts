import { i18nT } from '../../../common/i18n/utils';
import {
  CommonPerKeyEnum,
  CommonPerList,
  CommonRoleKeyEnum,
  CommonRoleList,
  NullRoleVal
} from '../constant';
import type { PermissionListType, RoleListType, RolePerMapType } from '../type';

/**
 * 系统工具托管密钥权限定义：
 * 协作者仅可被授予「使用权（read）」，不可获得写/管理权限。
 * 编辑、删除与修改分享范围严格归属创建者本人（tmbId === secret.tmbId），团队管理员/所有者亦不可越权修改。
 */
export const ToolSecretRoleList: RoleListType = {
  [CommonRoleKeyEnum.read]: {
    ...CommonRoleList[CommonRoleKeyEnum.read],
    description: i18nT('common:permission.read')
  },
  [CommonRoleKeyEnum.write]: {
    ...CommonRoleList[CommonRoleKeyEnum.write],
    checkBoxType: 'hidden'
  },
  [CommonRoleKeyEnum.manage]: {
    ...CommonRoleList[CommonRoleKeyEnum.manage],
    checkBoxType: 'hidden'
  }
};

export const ToolSecretPerList: PermissionListType = CommonPerList;

export const ToolSecretRolePerMap: RolePerMapType = new Map([
  [ToolSecretRoleList[CommonRoleKeyEnum.read].value, ToolSecretPerList[CommonPerKeyEnum.read]]
]);

export const ToolSecretDefaultRoleVal = NullRoleVal;
