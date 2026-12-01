import { useCallback } from 'react';
import { useWorkflowSnapshotGetter } from '../nodes/render/useWorkflowDocument';

export const useWorkflowUtils = () => {
  // 名称只在新建或复制时分配，因此用非订阅 getter 读当前文档。
  // 订阅语义快照会让每个节点菜单（NodeCard 的 MenuRender）与添加节点侧边栏在任意字段提交时全量重渲染。
  const getWorkflow = useWorkflowSnapshotGetter();

  /** 按当前节点名称分配名称，并在本次添加操作内保留已分配的名称。 */
  const createNodeNameAllocator = useCallback(() => {
    const usedNames = new Set(getWorkflow()?.nodes.map((node) => node.name));

    return (requestedName: string) => {
      const baseName = requestedName.replace(/#\d+$/, '');
      let suffix = 2;
      let name = requestedName;

      while (usedNames.has(name)) {
        name = `${baseName}#${suffix}`;
        suffix += 1;
      }

      usedNames.add(name);
      return name;
    };
  }, [getWorkflow]);

  return {
    createNodeNameAllocator
  };
};
