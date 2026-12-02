import { Permission, type PerConstructPros } from '../controller';
import {
  ToolSecretDefaultRoleVal,
  ToolSecretPerList,
  ToolSecretRoleList,
  ToolSecretRolePerMap
} from './constant';

export class ToolSecretPermission extends Permission {
  constructor(props?: PerConstructPros) {
    const resolvedProps: PerConstructPros = {
      ...props,
      role: props?.role ?? ToolSecretDefaultRoleVal,
      roleList: ToolSecretRoleList,
      rolePerMap: ToolSecretRolePerMap,
      perList: ToolSecretPerList
    };
    super(resolvedProps);
  }
}
