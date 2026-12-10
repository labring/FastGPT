import { BucketNameEnum } from './constants';
import { ObjectIdSchema } from '../type/mongo';
import { strictEnum } from '../zod/enum';
import z from 'zod';

const FileTokenQuerySchema = z.object({
  bucketName: strictEnum(BucketNameEnum, {
    reason: '文件访问令牌 Bucket 鉴权边界强校验'
  }),
  teamId: ObjectIdSchema,
  uid: z.string().nonempty(),
  fileId: z.string().nonempty(),
  customExpireMinutes: z.number().optional()
});
export type FileTokenQuery = z.infer<typeof FileTokenQuerySchema>;
