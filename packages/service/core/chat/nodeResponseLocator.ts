import crypto from 'crypto';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  type ChildrenResponseField,
  childrenResponseFields,
  getNodeResponseIdentityKey,
  type SparseNodeResponseMergeItem
} from '@fastgpt/global/core/chat/utils/mergeNode';
import { ApiHttpError } from '../../common/http/apiError';
import { serviceEnv } from '../../env';
import type { ChatSourceParams } from './source';

export type NodeResponseLocatorContext = {
  teamId: string;
  accessScope: 'internal' | 'outLinkPlugin' | 'outLinkPublic';
};
export type NodeResponseLocatorScope = ChatSourceParams & {
  chatId: string;
  chatItemDataId: string;
};
type LocatorBinding = NodeResponseLocatorContext &
  NodeResponseLocatorScope & { nodeResponseId: string; parentId?: string };
type TreeNode<Self> = { id?: string; parentId?: string } & Partial<
  Record<ChildrenResponseField, readonly Self[] | undefined>
>;
type VisitCtx = { parentId?: string; field?: ChildrenResponseField };
type LocatorPayload = {
  v: 1;
  rowIds: string[];
  latestRowId: string;
  rowCount: number;
  hasChildren?: 1;
};
type IndexedRow = { _id: string; data?: SparseNodeResponseMergeItem; offloadKey?: string };

const MAX_LOCATOR_ROWS = 32;
const MAX_LOCATOR_LEN = 2048;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const invalidLocatorError = () => new ApiHttpError(400, CommonErrEnum.invalidParams);
const isEntityId = (value: unknown): value is string =>
  typeof value === 'string' && isValidEntityId(value);

export const identityOf = (node: { id?: string; parentId?: string }, fallbackParentId?: string) =>
  getNodeResponseIdentityKey({ id: node.id, parentId: node.parentId || fallbackParentId });
export const hasInlineChildren = (node?: TreeNode<unknown>) =>
  Boolean(node && childrenResponseFields.some((field) => Boolean(node[field]?.length)));

export const visitNodeTree = <T extends TreeNode<T>>(
  nodes: readonly T[],
  visitor: (node: T, ctx: VisitCtx) => boolean | void
): boolean => {
  const walk = (list: readonly T[], ctx: VisitCtx): boolean =>
    list.some((node) => {
      if (!node) return false;
      const parentId = node.parentId || ctx.parentId;
      return (
        visitor(node, { parentId, field: ctx.field }) === true ||
        childrenResponseFields.some(
          (field) =>
            Array.isArray(node[field]) &&
            walk(node[field], { parentId: node.id || parentId, field })
        )
      );
    });
  return walk(nodes, {});
};

const isValidLocatorPayload = (raw: unknown): raw is LocatorPayload => {
  if (!isPlainRecord(raw) || raw.v !== 1) return false;
  const { rowIds, latestRowId, rowCount, hasChildren } = raw;
  if (hasChildren !== undefined && hasChildren !== 1) return false;
  if (!Array.isArray(rowIds) || !rowIds.length || rowIds.length > MAX_LOCATOR_ROWS) return false;
  if (!isEntityId(latestRowId) || !Number.isInteger(rowCount) || Number(rowCount) < rowIds.length)
    return false;
  return rowIds.every(isEntityId) && new Set(rowIds).size === rowIds.length;
};

const signLocatorAad = (payloadBase64: string, b: LocatorBinding) => {
  const aad = [
    payloadBase64,
    b.teamId,
    b.sourceType,
    b.sourceId,
    b.chatId,
    b.chatItemDataId,
    b.nodeResponseId,
    b.parentId ?? '',
    b.accessScope
  ];
  return crypto
    .createHmac('sha256', `chat-node-locator:v1:${serviceEnv.FILE_TOKEN_KEY}`)
    .update(JSON.stringify(aad))
    .digest('base64url');
};

const canUseLocator = (ctx?: NodeResponseLocatorContext): ctx is NodeResponseLocatorContext =>
  Boolean(serviceEnv.FILE_TOKEN_KEY && ctx?.teamId && ctx.accessScope !== 'outLinkPublic');

/** 校验定位令牌格式、分离 AAD HMAC 签名与载荷结构；任一不匹配立刻 fail-closed 抛 400。 */
export const verifyNodeResponseLocator = (
  locator: string,
  binding: LocatorBinding
): LocatorPayload => {
  if (!canUseLocator(binding) || !locator || locator.length > MAX_LOCATOR_LEN)
    throw invalidLocatorError();
  const parts = locator.split('.');
  if (parts.length !== 2 || !parts.every((part) => part && BASE64URL_RE.test(part)))
    throw invalidLocatorError();
  const [payloadBase64, signature] = parts;
  const expected = Buffer.from(signLocatorAad(payloadBase64, binding), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual))
    throw invalidLocatorError();
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf8'));
    if (isValidLocatorPayload(parsed)) return parsed;
  } catch {}
  throw invalidLocatorError();
};

/** 为满足极简自洽充分条件的 Stage 1 外置节点签发 `{ v: 1, rowIds, latestRowId, rowCount, hasChildren? }` 定位令牌。 */
export const buildNodeResponseLocators = (params: {
  rawRowCount: number;
  selectedRows: readonly IndexedRow[];
  offloadedKeys: ReadonlySet<string>;
  childfulParents?: ReadonlySet<string>;
  scope: NodeResponseLocatorScope;
  locatorContext?: NodeResponseLocatorContext;
}): Map<string, string> | undefined => {
  const { rawRowCount, selectedRows, offloadedKeys, childfulParents, scope, locatorContext } =
    params;
  if (
    !canUseLocator(locatorContext) ||
    !offloadedKeys.size ||
    selectedRows.length !== rawRowCount ||
    !rawRowCount
  )
    return undefined;
  let latestRowId = selectedRows[0]._id;
  const rowsByRootKey = new Map<string, IndexedRow[]>();
  const rowCountByNodeId = new Map<string, number>();
  const inlineParentRefs = new Set<string>();
  for (const row of selectedRows) {
    if (row._id > latestRowId) latestRowId = row._id;
    if (!row.data?.id) continue;
    const rootKey = getNodeResponseIdentityKey(row.data);
    rowsByRootKey.set(rootKey, [...(rowsByRootKey.get(rootKey) ?? []), row]);
    const seenIds = new Set<string>();
    visitNodeTree([row.data], (curr, ctx) => {
      if (curr.id) seenIds.add(curr.id);
      if (ctx.field && curr.parentId) inlineParentRefs.add(curr.parentId);
    });
    seenIds.forEach((id) => rowCountByNodeId.set(id, (rowCountByNodeId.get(id) ?? 0) + 1));
  }
  const locators = new Map<string, string>();
  for (const [key, targetRows] of rowsByRootKey) {
    const sample = targetRows[0].data;
    if (!sample?.id || !offloadedKeys.has(key) || targetRows.length > MAX_LOCATOR_ROWS) continue;
    if (rowCountByNodeId.get(sample.id) !== targetRows.length) continue;
    const partial = targetRows.length < rawRowCount;
    if (
      partial &&
      (inlineParentRefs.has(sample.id) || targetRows.some((r) => hasInlineChildren(r.data)))
    )
      continue;
    const payload: LocatorPayload = {
      v: 1,
      rowIds: targetRows.map((row) => row._id),
      latestRowId,
      rowCount: rawRowCount,
      ...(partial && childfulParents?.has(key) ? { hasChildren: 1 } : {})
    };
    if (!isValidLocatorPayload(payload)) continue;
    const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const token = `${b64}.${signLocatorAad(b64, { ...scope, ...locatorContext, nodeResponseId: sample.id, parentId: sample.parentId || undefined })}`;
    if (token.length <= MAX_LOCATOR_LEN) locators.set(key, token);
  }
  return locators;
};
