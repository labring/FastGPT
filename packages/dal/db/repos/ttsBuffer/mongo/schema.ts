import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { TTS_BUFFER_TTL_SECONDS } from '../repo.type';

export const TTSBufferCollectionName = 'buffer_tts';

export type TTSBufferMongoDoc = {
  bufferId: string;
  text: string;
  buffer: Buffer;
  createTime?: Date | null;
};

const TTSBufferMongoSchema = new Schema(
  {
    bufferId: {
      type: String,
      required: true
    },
    text: {
      type: String,
      required: true
    },
    buffer: {
      type: Buffer,
      required: true
    },
    createTime: {
      type: Date,
      default: () => new Date()
    }
  },
  { versionKey: false }
);

/** TTSBuffer MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量索引，由 MongoRepositoryBase 构造期绑定 Model）。 */
export const ttsBufferMongoCollection = defineMongoCollection<TTSBufferMongoDoc>({
  name: TTSBufferCollectionName,
  datasource: 'main',
  schema: TTSBufferMongoSchema,
  indexes: [
    // 原样保留存量现行索引键名（bufferId_1 与 createTime_1 24h TTL），零重建兼容既有 Mongo 集群
    { key: { bufferId: 1 } },
    {
      key: { createTime: 1 },
      options: { expireAfterSeconds: TTS_BUFFER_TTL_SECONDS }
    },
    // 新增托管复合索引，覆盖 findAudioByKey(bufferId, text, createTime > minCreateTime) + sort({ createTime: -1, _id: -1 })，
    // 避免同音色多文本缓存命中退化为分组扫描与内存 SORT。
    {
      key: { bufferId: 1, text: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_buffer_tts_key_create_time' }
    }
  ]
});
