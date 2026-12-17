import { BucketNameEnum } from './constants';
import { ObjectIdSchema } from '../type/mongo';
import { strictEnum } from '../zod/enum';
import z from 'zod';

const FileTokenQuerySchema = z.object({
  bucketName: strictEnum(BucketNameEnum, {
    reason: '文件访问 JWT 载荷中的存储桶归属枚举，决定文件访问隔离域，不可静默降级'
  }),
  teamId: ObjectIdSchema,
  uid: z.string().nonempty(),
  fileId: z.string().nonempty(),
  customExpireMinutes: z.number().optional()
});
export type FileTokenQuery = z.infer<typeof FileTokenQuerySchema>;
