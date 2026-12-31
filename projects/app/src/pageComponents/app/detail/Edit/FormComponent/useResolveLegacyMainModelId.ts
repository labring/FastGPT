import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { useModelDetail } from '@/web/core/ai/model/useModelDetail';

/**
 * 旧版简易应用只持久化主模型名称，自动标签过滤复用主模型时需要可用的 modelId。
 * 名称能解析到系统模型时回填 modelId；已是规范 ID 或名称无法解析时保持原值，
 * 不覆盖用户在模型选择器中的后续修改。
 */
export const useResolveLegacyMainModelId = ({
  appForm,
  setAppForm
}: {
  appForm: AppFormEditFormType;
  setAppForm: Dispatch<SetStateAction<AppFormEditFormType>>;
}) => {
  const legacyModel = appForm.aiSettings.model;
  const needsResolve =
    isEmptyModelValue(appForm.aiSettings.modelId) && !isEmptyModelValue(legacyModel);
  const { model: resolvedModel } = useModelDetail({
    model: needsResolve ? legacyModel : undefined,
    modelType: ModelTypeEnum.llm
  });
  const resolvedModelId = resolvedModel?.modelId;

  useEffect(() => {
    if (!resolvedModelId) return;
    setAppForm((state) => {
      if (
        !isEmptyModelValue(state.aiSettings.modelId) ||
        isEmptyModelValue(state.aiSettings.model)
      ) {
        return state;
      }
      return {
        ...state,
        aiSettings: { ...state.aiSettings, modelId: resolvedModelId }
      };
    });
  }, [resolvedModelId, setAppForm]);
};
