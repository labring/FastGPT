import { getNodeResponseIdentityKey } from './mergeNode';

type Node = { id?: string; parentId?: string; childrenResponses?: readonly Node[] };

/** 收集不可根级提升/回退的逻辑身份键（顶层根键 + `childrenResponses` 跨多宿主重名键，含环保护）。 */
export const collectBlockedRootPromoteKeys = (nodes: readonly Node[]): Set<string> => {
  const blocked = new Set(nodes.flatMap((n) => (n.id ? [getNodeResponseIdentityKey(n)] : [])));
  const [seen, active] = [new Set<string>(), new Set<Node>()];
  const walk = (list: readonly Node[], pid?: string) => {
    for (const node of list) {
      if (!node || active.has(node)) continue;
      const parent = pid || undefined;
      const attached = pid !== undefined && (!node.parentId || node.parentId === parent);
      if (attached && node.id) {
        const key = getNodeResponseIdentityKey({ id: node.id, parentId: node.parentId || parent });
        (seen.has(key) ? blocked : seen).add(key);
      }
      if (node.childrenResponses?.length && (pid === undefined || attached || node.id === parent)) {
        active.add(node);
        walk(node.childrenResponses, node.id || node.parentId || pid || '');
        active.delete(node);
      }
    }
  };
  walk(nodes);
  return blocked;
};
