import { GET, DELETE, POST, POSTRawFile } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import {
  normalizeFolderAccessModeItem,
  normalizeFolderListItem
} from '@/web/common/folder/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import { fetchWithSession } from '@fastgpt/web/common/auth/session';
import { streamFetch, type StreamResponseType } from '@/web/common/api/fetch';
import { downloadFetch } from '@/web/common/system/utils';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { EventStreamContentType, fetchEventSource } from '@fortaine/fetch-event-source';
import { getLanguageRequestHeaders } from '@fastgpt/web/i18n/utils';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  AgentSkillCategoryReadSchema,
  AgentSkillCreationStatusReadSchema,
  AgentSkillSourceReadSchema,
  AgentSkillTypeReadSchema,
  type AgentSkillCategoryRead,
  type AgentSkillCreationStatusRead,
  type AgentSkillSourceRead,
  type AgentSkillTypeRead
} from '@fastgpt/global/core/ai/skill/type';
import type { SandboxStatusItemType } from '@fastgpt/global/core/chat/type';
import type {
  ListSkillsResponse,
  ListSkillsV2Query,
  ChangeSkillOwnerBody,
  ChangeSkillOwnerResponse,
  CreateSkillBody,
  GetSkillDetailQuery,
  GetSkillDetailResponse,
  UpdateSkillBody,
  CopySkillBody,
  CopySkillResponse,
  SaveDeploySkillBody,
  SaveDeploySkillResponse,
  GetSkillFolderPathQuery,
  GetSkillFolderPathResponse,
  CreateSkillFolderBody,
  SkillDebugChatBody,
  ListSkillVersionsBody,
  ListSkillVersionsResponse,
  SkillRuntimeBody,
  SwitchSkillVersionBody,
  UpdateSkillVersionBody,
  ImportSkillQuery
} from '@fastgpt/global/openapi/core/ai/skill/api';
import type { StartChatFnProps } from '@/components/core/chat/ChatContainer/type';
import type {
  BatchResourceActionResponse,
  BatchResourceDeleteBody,
  BatchResourceMoveBody
} from '@fastgpt/global/openapi/common/batch/api';

/** 归一化技能列表与详情响应的跨版本枚举字段，缺省的可选字段保留无键语义，未知枚举安全降级为 `'unknown'`。 */
const normalizeSkillEnumFields = <
  T extends {
    source: AgentSkillSourceRead;
    type?: AgentSkillTypeRead;
    category: AgentSkillCategoryRead[];
    creationStatus?: AgentSkillCreationStatusRead;
  }
>(
  item: T,
  { requireType }: { requireType: boolean }
): T => ({
  ...item,
  source: AgentSkillSourceReadSchema.parse(item.source),
  ...(requireType || item.type !== undefined
    ? { type: AgentSkillTypeReadSchema.parse(item.type) }
    : {}),
  category: Array.isArray(item.category)
    ? item.category.map((category) => AgentSkillCategoryReadSchema.parse(category))
    : [],
  ...(item.creationStatus !== undefined
    ? { creationStatus: AgentSkillCreationStatusReadSchema.parse(item.creationStatus) }
    : {})
});

/** 分页或按 ID 获取 Skill 列表；提供 ID 时优先按 ID 查询。 */
export const getSkillListV2 = async (
  data: ListSkillsV2Query,
  cancelToken?: AbortController
): Promise<ListSkillsResponse> =>
  normalizeListResponse(
    await POST<ListSkillsResponse>({ url: '/core/ai/skill/listV2', data, config: { cancelToken } }),
    (item) =>
      normalizeSkillEnumFields(normalizeFolderListItem(item, 'skill'), { requireType: true })
  );

/** 获取 Skill 详情 */
export const getSkillDetail = async (
  data: GetSkillDetailQuery
): Promise<GetSkillDetailResponse> => {
  const res = assertResponseObject(
    await GET<GetSkillDetailResponse>({ url: '/core/ai/skill/detail', params: data }),
    'skill detail'
  );
  return normalizeSkillEnumFields(res, { requireType: false });
};

/** 创建 Skill（支持 AI 辅助生成 SKILL.md） */
export const postCreateSkill = (data: CreateSkillBody) =>
  POST<string>({ url: '/core/ai/skill/create', data });

/** 更新 Skill 基本信息（名称、描述、分类、配置、头像） */
export const postUpdateSkill = (data: UpdateSkillBody) =>
  POST({ url: '/core/ai/skill/update', data });

/** 创建 Skill 副本 */
export const postCopySkill = (data: CopySkillBody) =>
  POST<CopySkillResponse>({ url: '/core/ai/skill/copy', data });

/** 删除 Skill */
export const deleteSkill = (skillId: string) =>
  DELETE({ url: '/core/ai/skill/delete', data: { skillId } });

export const batchMoveSkills = (data: BatchResourceMoveBody) =>
  POST<BatchResourceActionResponse>({ url: '/core/ai/skill/batch/move', data });

export const batchDeleteSkills = (data: BatchResourceDeleteBody) =>
  POST<BatchResourceActionResponse>({ url: '/core/ai/skill/batch/delete', data });

/** 以原始请求体导入 `.zip` 技能包，文件流不落 FastGPT 本地临时目录。 */
export const importSkill = ({
  file,
  ...query
}: Omit<ImportSkillQuery, 'filename'> & { file: File }) =>
  POSTRawFile<string>({
    url: '/core/ai/skill/import',
    file,
    query: {
      filename: file.name,
      ...query
    }
  });

/** 从 Sandbox 打包并发布新版本 */
export const postSaveDeploySkill = (data: SaveDeploySkillBody) =>
  POST<SaveDeploySkillResponse>({ url: '/core/ai/skill/save-deploy', data });

/** 初始化 Skill Edit runtime sandbox — SSE 流式版本，逐阶段回调 */
export const streamInitSkillRuntime = ({
  data,
  onStatus,
  onError,
  abortCtrl
}: {
  data: SkillRuntimeBody;
  onStatus: (status: SandboxStatusItemType) => void;
  onError: (err: string) => void;
  abortCtrl: AbortController;
}): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      abortCtrl.abort('Timeout');
    }, 60000);

    fetchEventSource(getWebReqUrl('/api/core/ai/skill/runtime/init'), {
      fetch: fetchWithSession,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getLanguageRequestHeaders()
      },
      body: JSON.stringify(data),
      signal: abortCtrl.signal,
      async onopen(res) {
        clearTimeout(timeoutId);
        if (!res.ok || !res.headers.get('content-type')?.startsWith(EventStreamContentType)) {
          try {
            const errData = await res.clone().json();
            reject(errData?.message || 'SSE open failed');
          } catch {
            reject('SSE open failed');
          }
        }
      },
      onmessage({ event, data: rawData }) {
        if (event === SseResponseEventEnum.sandboxStatus) {
          try {
            const status: SandboxStatusItemType = JSON.parse(rawData);
            onStatus(status);
          } catch {}
        } else if (event === SseResponseEventEnum.error) {
          try {
            const err = JSON.parse(rawData);
            onError(err?.message || 'Unknown error');
          } catch {
            onError(rawData || 'Unknown error');
          }
        }
      },
      onclose() {
        resolve();
      },
      onerror(err) {
        clearTimeout(timeoutId);
        reject(err?.message || String(err) || 'SSE connection error');
        throw err;
      },
      openWhenHidden: true
    });
  });

/** 发起 Skill 调试对话，使用 Skill 专属鉴权与编辑沙箱运行态。 */
export const streamSkillDebugChat = ({
  data,
  onMessage,
  abortCtrl
}: {
  data: SkillDebugChatBody;
  onMessage: StartChatFnProps['generatingMessage'];
  abortCtrl: AbortController;
}): Promise<StreamResponseType> => {
  const { feConfigs } = useSystemStore.getState();
  return streamFetch({
    url: feConfigs?.isPlus ? '/api/proApi/core/ai/skill/debugChat' : '/api/core/ai/skill/debugChat',
    data,
    onMessage,
    abortCtrl
  });
};

/** 创建 Skill 文件夹 */
export const postCreateSkillFolder = (data: CreateSkillFolderBody) =>
  POST({ url: '/core/ai/skill/folder/create', data });

/** 获取 Skill 文件夹路径 */
export const getSkillFolderPath = async (
  data: GetSkillFolderPathQuery
): Promise<GetSkillFolderPathResponse> =>
  normalizeArrayResponse(
    await GET<GetSkillFolderPathResponse>({ url: '/core/ai/skill/folder/path', params: data }),
    (item) => normalizeFolderAccessModeItem(item, 'skill folder path item')
  );

/** 导出当前 Skill 编辑沙盒工作区压缩包（触发浏览器下载） */
export const exportSkill = (skillId: string, skillName: string) => {
  const { setLoading } = useSystemStore.getState();
  setLoading(true);
  return downloadFetch({
    url: `/api/core/ai/skill/export?skillId=${encodeURIComponent(skillId)}`,
    filename: `${skillName}.zip`,
    waitResponse: true
  }).finally(() => {
    setLoading(false);
  });
};

/** 获取 Skill 历史版本列表（支持分页滚动加载） */
export const getSkillVersionList = async (
  data: ListSkillVersionsBody
): Promise<ListSkillVersionsResponse> =>
  normalizeListResponse(
    await POST<ListSkillVersionsResponse>({ url: '/core/ai/skill/version/list', data }),
    (item) => ({
      ...item,
      sourceMember: normalizeSourceMember(item.sourceMember, 'skill version sourceMember')
    })
  );

/** 切换 Skill 当前激活版本 */
export const postSwitchSkillVersion = (data: SwitchSkillVersionBody) =>
  POST({ url: '/core/ai/skill/version/switch', data });

/** 更新 Skill 版本名称 */
export const postUpdateSkillVersion = (data: UpdateSkillVersionBody) =>
  POST({ url: '/core/ai/skill/version/update', data });

/** 恢复 Skill 权限继承 */
export const resumeInheritPer = (skillId: string) =>
  GET({ url: '/core/ai/skill/resumeInheritPermission', params: { skillId } });

/** 转让 Skill 所有者 */
export const postChangeSkillOwner = (data: ChangeSkillOwnerBody) =>
  POST<ChangeSkillOwnerResponse>({ url: '/proApi/core/ai/skill/changeOwner', data });
