import { deletedEmbeddingModelId } from '@fastgpt/global/core/ai/model/issue';

/** 占位索引模型的名称随界面语言渲染，普通模型保留目录中的名称。 */
export const getReplacementSourceDisplay = (
  { modelId, name }: { modelId: string; name: string },
  t: (key: 'config_model:personal_model_deleted') => string
) =>
  modelId === deletedEmbeddingModelId
    ? {
        name: t('config_model:personal_model_deleted'),
        color: 'var(--light-general-on-surface-lowest, var(--chakra-colors-myGray-500))'
      }
    : { name, color: undefined };
