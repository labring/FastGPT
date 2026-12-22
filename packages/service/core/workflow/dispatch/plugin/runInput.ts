import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  normalizeChatFileStoreValue,
  normalizeChatFileStoreValues
} from '../../../chat/fileStoreValue';
import { getWorkflowContext } from '../context';
import { getModuleFileAmountLimit } from '@fastgpt/global/core/workflow/fileLimit';

const DEFAULT_PLUGIN_FILE_INPUT_MAX_FILES = 5;

export type PluginInputProps = ModuleDispatchProps<{
  [key: string]: any;
}>;
export type PluginInputResponse = DispatchNodeResultType<{
  [NodeOutputKeyEnum.userFiles]?: string[];
  [key: string]: any;
}>;

/** 将 Plugin Input 的 fileSelect 值登记到当前 Workflow 文件上下文并输出模型 URL。 */
export const dispatchPluginInput = async (
  props: PluginInputProps
): Promise<PluginInputResponse> => {
  const { params, query, node } = props;
  const { files } = chatValue2RuntimePrompt(query);
  const { fileContext, variableContext } = getWorkflowContext();
  // 插件独立调试和直接运行不会经过父工作流的插件节点。
  for (const input of node.inputs) {
    if (input.renderTypeList.includes(FlowNodeInputTypeEnum.password)) {
      variableContext.secretRegistry?.register(params[input.key]);
    }
  }
  const userMaxFileAmount = fileContext.limits.maxFileAmount;
  const fileInputMaxFiles = new Map(
    node.inputs
      .filter((input) => input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect))
      .map(
        (input) =>
          [
            input.key,
            getModuleFileAmountLimit({
              userMaxFileAmount,
              moduleMaxFileAmount: input.maxFiles,
              defaultModuleMaxFileAmount: DEFAULT_PLUGIN_FILE_INPUT_MAX_FILES
            })
          ] as const
      )
  );

  /*
    对 params 中文件类型数据进行处理
    * 插件单独运行时，这里会是文件对象数组
    * 插件调用时，这个参数可能已经被转换成 string[]
  */
  await Promise.all(
    Object.keys(params).map(async (key) => {
      const val = params[key];
      const maxFiles = fileInputMaxFiles.get(key);
      if (maxFiles !== undefined && Array.isArray(val)) {
        // 文件选择器未选文件时可能提交无 key/url 的占位项，应按空输入处理。
        const fileItems = val
          .filter((fileItem) => {
            if (typeof fileItem === 'string') return fileItem.trim().length > 0;
            return (
              !!fileItem && typeof fileItem === 'object' && Boolean(fileItem.key || fileItem.url)
            );
          })
          .slice(0, maxFiles);
        const fileUrls = await Promise.all(
          fileItems.map(async (fileItem) => {
            const storeValue =
              typeof fileItem === 'string'
                ? normalizeChatFileStoreValue({ url: fileItem })
                : normalizeChatFileStoreValues([fileItem])[0];
            if (!storeValue) throw new UserError('Invalid workflow plugin file');

            const existingRef = fileContext.resolveInputFile(storeValue);
            if (existingRef) return existingRef.modelUrl;
            const ref = await fileContext.register({
              file: storeValue,
              source: 'plugin'
            });
            return ref?.modelUrl;
          })
        );
        params[key] = fileUrls.filter(
          (url): url is string => typeof url === 'string' && Boolean(url)
        );
      }
    })
  );

  return {
    data: {
      ...params,

      // 旧版本适配
      [NodeOutputKeyEnum.userFiles]: files
        .map((item) => {
          return item?.url ?? '';
        })
        .filter(Boolean)
    },
    [DispatchNodeResponseKeyEnum.nodeResponse]: {}
  };
};
