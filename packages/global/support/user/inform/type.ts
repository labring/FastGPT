import { fallbackEnum } from '../../../common/zod/enum';
import { InformLevelEnum, type SendInformTemplateCodeEnum } from './constants';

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
