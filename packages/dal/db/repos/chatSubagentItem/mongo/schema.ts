import { Schema } from 'mongoose';
import {
  ChatSourceTypeEnum,
  SUB_AGENT_RUN_STATUS_VALUES,
  type SubAgentRunStatus
} from '@fastgpt/global/core/chat/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const ChatSubagentItemCollectionName = 'chat_subagent_items';

export type ChatSubagentItemMongoDoc = {
  teamId: unknown;
  subSessionId: unknown;
  targetAppId: unknown;
  rootSourceType: ChatSourceTypeEnum;
  rootSourceId: unknown;
  rootChatId: string;
  rootChatItemDataId: string;
  runSeq: number;
  parentRunSeq?: number;
  status: SubAgentRunStatus;
  createdAt: Date;
  input: unknown;
  steps: unknown;
  /** 超阈值子 Agent `{ input, steps }` 直卸 S3 的对象键指针（外置时库内 `input`/`steps` 为 `[]`）。 */
  offloadKey?: string;
};

const ChatSubagentItemMongoSchema = new Schema(
  {
    teamId: { type: Schema.Types.ObjectId, required: true },
    subSessionId: { type: Schema.Types.ObjectId, required: true },
    targetAppId: { type: Schema.Types.ObjectId, required: true },
    rootSourceType: { type: String, enum: Object.values(ChatSourceTypeEnum), required: true },
    rootSourceId: { type: Schema.Types.ObjectId, required: true },
    rootChatId: { type: String, required: true },
    rootChatItemDataId: { type: String, required: true },
    runSeq: { type: Number, required: true },
    parentRunSeq: { type: Number },
    status: { type: String, enum: [...SUB_AGENT_RUN_STATUS_VALUES], required: true },
    createdAt: { type: Date, required: true },
    input: { type: Schema.Types.Mixed, required: true },
    steps: { type: Schema.Types.Mixed, required: true },
    offloadKey: { type: String, default: undefined }
  },
  { minimize: false, timestamps: false, versionKey: false }
);

/** ChatSubagentItem MongoDB 纯声明式集合定义（1-run-1-doc，2 条 fg_ 托管索引，零导入副作用）。 */
export const chatSubagentItemMongoCollection = defineMongoCollection<ChatSubagentItemMongoDoc>({
  name: ChatSubagentItemCollectionName,
  datasource: 'main',
  schema: ChatSubagentItemMongoSchema,
  indexes: [
    // 1. 唯一顺序键：终态单轮落盘防并发重复 + 单轮懒加载与保序全量拉取（23B）
    {
      key: { subSessionId: 1, runSeq: 1 },
      options: { name: 'fg_sub_item_session_run', unique: true }
    },
    // 2. 非递归嵌套树生命周期索引：整源/批删、Pro Cron 清理与 resetChat 改绑（21B）
    {
      key: { rootSourceType: 1, rootSourceId: 1, rootChatId: 1 },
      options: { name: 'fg_sub_item_root_chat' }
    }
  ]
});
