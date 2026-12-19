import { connectionMongo, Types } from '@fastgpt/service/common/mongo';

/** 读取或构造知识库模型问题的原始持久化状态，包括旧 BSON 槽位和未知枚举。 */
export const getDatasetRawCollection = () => connectionMongo.connection.collection('datasets');

export const findDatasetRawDoc = async (id: string | Types.ObjectId) => {
  const row = await getDatasetRawCollection().findOne({ _id: new Types.ObjectId(id) });
  if (row === null) return null;
  const {
    _id,
    agentModelId,
    vlmModelId,
    audioModelId,
    videoModelId,
    vectorModelId,
    modelIssues,
    ...fields
  } = row;
  const normalizeSlot = (value: unknown) =>
    value instanceof Types.ObjectId ? value.toHexString() : value;
  return {
    ...fields,
    ...(Object.hasOwn(row, 'modelIssues') && { modelIssues }),
    _id: _id.toHexString(),
    agentModelId: normalizeSlot(agentModelId),
    vlmModelId: normalizeSlot(vlmModelId),
    audioModelId: normalizeSlot(audioModelId),
    videoModelId: normalizeSlot(videoModelId),
    vectorModelId: normalizeSlot(vectorModelId)
  };
};
