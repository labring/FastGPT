import { ChatSourceEnum } from '../constants';
import { ChatSourceReadSchema } from '../schema';

const KNOWN_CHAT_SOURCE_VALUES = ChatSourceReadSchema.unwrap().options;

/**
 * 归一化渠道来源 Mongo 表达式：新分类优先，缺失（含 null）时回退旧 source，
 * 再按公共 schema 的枚举范围归类；名称、空值、数组等均归为 unknown，供筛选和聚合分组复用。
 */
export const buildChatPublishSourceExpr = () => ({
  $let: {
    vars: { source: { $ifNull: ['$publishSource.type', '$source'] } },
    in: {
      $cond: [{ $in: ['$$source', KNOWN_CHAT_SOURCE_VALUES] }, '$$source', ChatSourceEnum.unknown]
    }
  }
});

/**
 * 按统一来源分类构造 Mongo 筛选条件；省略参数不筛选，空数组保持未选择语义。
 * 应用、团队和时间范围仍由调用方限定。
 */
export const buildChatPublishSourceFilter = (sources?: readonly string[]) =>
  sources === undefined
    ? {}
    : {
        $expr: {
          $in: [buildChatPublishSourceExpr(), { $literal: [...sources] }]
        }
      };
