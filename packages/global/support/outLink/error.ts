import { UserError } from '../../common/error/utils';

/** 发布渠道的限额拒绝，错误文案由渠道自身生成，可展示给访问者。 */
export class OutLinkLimitError extends UserError {}
