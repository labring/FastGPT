import { fallbackEnum, strictEnum } from '../../../common/zod/enum';
import { InformLevelEnum, type SendInformTemplateCodeEnum } from './constants';

const INFORM_LEVEL_VALUES = Object.values(InformLevelEnum) as [
  `${InformLevelEnum}`,
  ...`${InformLevelEnum}`[]
];

export const InformLevelWriteSchema = strictEnum(INFORM_LEVEL_VALUES, {
  reason: '用户通知等级写入路径不可静默降级'
});
export const InformLevelReadSchema = fallbackEnum(InformLevelEnum);

export type SendInformProps = {
  level: `${InformLevelEnum}`;
  templateCode: `${SendInformTemplateCodeEnum}`;
  templateParam: Record<string, any>;
  customLockMinutes?: number; // custom lock minutes
};

export type SendInform2UserProps = SendInformProps & {
  teamId: string;
};

export type UserInformSchema = {
  _id: string;
  userId: string;
  teamId?: string;
  time: Date;
  level: `${InformLevelEnum}`;
  title: string;
  content: string;
  read: boolean;
};

export type UserInformType = {
  _id: string;
  userId: string;
  teamId?: string;
  teamName?: string;
  time: Date;
  level: `${InformLevelEnum}`;
  title: string;
  content: string;
  read: boolean;
};
