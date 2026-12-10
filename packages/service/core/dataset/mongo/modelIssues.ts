import { MongoDatasetData } from '../data/schema';
import { Types } from '../../../common/mongo';

/** 只统计已鉴权的当前页知识库，按数据分块计数。 */
export const countModelIssueDatasetData = async ({
  teamId,
  datasetIds
}: {
  teamId: string;
  datasetIds: string[];
}): Promise<Map<string, number>> => {
  if (datasetIds.length === 0) return new Map();
  const counts = await MongoDatasetData.aggregate<{ _id: Types.ObjectId; count: number }>([
    {
      $match: {
        teamId: new Types.ObjectId(teamId),
        datasetId: { $in: datasetIds.map((id) => new Types.ObjectId(id)) }
      }
    },
    { $group: { _id: '$datasetId', count: { $sum: 1 } } }
  ]);
  return new Map(counts.map(({ _id, count }) => [String(_id), count]));
};
