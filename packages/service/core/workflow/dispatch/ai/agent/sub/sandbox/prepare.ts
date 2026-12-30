import { loadWorkflowSkillResources } from '../../../../../resource/service';
import type { AgentInputFile } from '../../adapter/userContext';
import type { BuiltinSkillSource } from '@fastgpt/global/core/ai/skill/runtime/builtin';
import type { SelectedAgentSkillItemType } from '@fastgpt/global/core/app/formEdit/type';
import {
  type DeployedSkillInfo,
  type DeployedSkillVersion
} from '../../../../../../ai/sandbox/application/runtime/skill/types';
import {
  getAgentSkillInfos,
  injectAgentSkillFilesToSandbox
} from '../../../../../../ai/sandbox/application/runtime/skill/core';
import { syncBuiltinSkillsToSandbox } from '../../../../../../ai/sandbox/application/runtime/skill/builtin';
import {
  injectCurrentInputFiles,
  preparePackageMirrors,
  prepareSandbox,
  prepareWorkDirectory,
  type SandboxPrepareContext,
  type SandboxPrepareStep
} from '../../../../../../ai/sandbox/application/runtime/prepare';
import {
  prepareAgentSandboxRuntime,
  SANDBOX_BUILTIN_SKILLS_ROOT_PATH
} from '../../../../../../ai/sandbox/application/runtime';
import { runAgentSkillVersionEntrypoints } from '../../../../../../ai/sandbox/application/runtime/skill/entrypoint';
import {
  runSandboxEntrypoint,
  withAgentSandboxLease
} from '../../../../../../ai/sandbox/application/runtime/entrypoint';
import { type SandboxClient } from '../../../../../../ai/sandbox/application/runtime/client';
import {
  buildSandboxInputFileScopeKey,
  getSandboxInputFileNameAllocation
} from '../../../../../../ai/sandbox/utils';
import { disconnectSandbox } from '../../../../../../ai/sandbox/infrastructure/opensandbox/opensandbox';
import { getRunningSandboxId } from '../../../../../../ai/sandbox/utils/id';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getWorkflowContext } from '../../../../context';

export type AgentSandboxPrepareContext = SandboxPrepareContext & {
  sandboxClient: SandboxClient;
  deployedSkillVersions: DeployedSkillVersion[];
  skillInfos: DeployedSkillInfo[];
  skillScanDirectories: string[];
};

export type AgentSandboxPrepareAction = SandboxPrepareStep<AgentSandboxPrepareContext>;

type EnsureAgentSandboxRuntimeParams = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId: string;
  chatId: string;
  tmbId: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
  needSandboxRuntime: boolean;
  sandboxEntrypoint?: string;
  sandboxEntrypointScope: string;
  skillIds: string[];
  selectedSkills?: SelectedAgentSkillItemType[];
  editSkillId?: string;
  prepareActions?: AgentSandboxPrepareAction[];
  currentFiles: AgentInputFile[];
  onUpgrade?: () => void;
  onUpgradeComplete?: () => void;
};
type EnsureAgentSandboxRuntimeResult = {
  sandboxClient?: SandboxClient;
  currentWorkingDirectory?: string;
  skillInfos: DeployedSkillInfo[];
};

/**
 * 确保 Agent 本轮 sandbox runtime 可用。
 *
 * workflow 层显式编排本轮 sandbox 生命周期；runtime 层只暴露具体原子能力。
 */
export async function ensureAgentSandboxRuntime({
  sourceType,
  sourceId,
  userId,
  chatId,
  tmbId,
  hasVerifiedMember,
  isAnonymousVisitor,
  needSandboxRuntime,
  sandboxEntrypoint,
  sandboxEntrypointScope,
  skillIds,
  selectedSkills,
  editSkillId,
  prepareActions = [],
  currentFiles,
  onUpgrade,
  onUpgradeComplete
}: EnsureAgentSandboxRuntimeParams): Promise<EnsureAgentSandboxRuntimeResult> {
  if (!needSandboxRuntime) {
    return {
      skillInfos: []
    };
  }

  const readInputFile = (url: string) => getWorkflowContext().fileContext.readBuffer({ url });
  const workflowSandboxContext = getWorkflowContext().sandboxContext;
  const scopeKey = buildSandboxInputFileScopeKey({
    sourceType,
    sourceId,
    userId,
    chatId
  });
  return withAgentSandboxLease({
    sandboxId: getRunningSandboxId({ sourceType, sourceId, userId }),
    fn: async (lease) => {
      const sandboxContext = await prepareAgentSandboxRuntime({
        sourceType,
        sourceId,
        userId,
        chatId,
        onUpgrade,
        onUpgradeComplete
      });
      lease?.assertValid();
      const inputFileAllocation = getSandboxInputFileNameAllocation({
        scopeKey,
        contextOwner: workflowSandboxContext,
        sandbox: sandboxContext.sandboxClient.opensandbox,
        workDirectory: sandboxContext.workDirectory
      });
      const context = {
        ...sandboxContext,
        sandbox: sandboxContext.sandboxClient.opensandbox,
        lease,
        inputFileAllocation,
        deployedSkillVersions: [],
        skillInfos: [],
        skillScanDirectories: []
      };

      const prepareSelectedSkillsAndInputFiles: AgentSandboxPrepareAction = async (stepContext) => {
        const [skillPreparedContext, filePreparedContext] = await Promise.all([
          injectSelectedSkillFiles({
            tmbId,
            hasVerifiedMember,
            isAnonymousVisitor,
            skillIds,
            selectedSkills
          })(stepContext),
          injectCurrentInputFiles(currentFiles, readInputFile)(stepContext)
        ]);
        return {
          ...filePreparedContext,
          ...skillPreparedContext
        };
      };

      const preparedContext = await (editSkillId
        ? prepareSandbox(
            context,
            prepareWorkDirectory(),
            preparePackageMirrors(),
            injectCurrentInputFiles(currentFiles, readInputFile),
            ...prepareActions,
            scanEditDebugSkillInfos
          )
        : prepareSandbox(
            context,
            prepareWorkDirectory(),
            preparePackageMirrors(),
            prepareSelectedSkillsAndInputFiles,
            ...prepareActions,
            runSandboxEntrypoint({ sandboxEntrypoint, scope: sandboxEntrypointScope }),
            runSelectedSkillEntrypoints,
            scanSelectedSkillInfos
          ));

      return {
        sandboxClient: sandboxContext.sandboxClient,
        currentWorkingDirectory: sandboxContext.workDirectory,
        skillInfos: preparedContext.skillInfos
      };
    }
  });
}

/**
 * 创建“同步内置 Skill 到当前 sandbox”的 prepare action。
 *
 * 调用方只提供内置 Skill 文件来源；具体同步位置和后续扫描目录登记
 * 都在 sandbox prepare 生命周期内完成，避免 API 层感知 sandbox 细节。
 */
export const createBuiltinSkillPrepareAction =
  ({
    getSources,
    injectToSandbox = syncBuiltinSkillsToSandbox
  }: {
    getSources: () => Promise<BuiltinSkillSource[]>;
    injectToSandbox?: typeof syncBuiltinSkillsToSandbox;
  }): AgentSandboxPrepareAction =>
  async (context) => {
    const sources = await getSources();
    if (sources.length === 0) return context;

    await injectToSandbox({
      sandbox: context.sandbox,
      sources
    });

    const builtinSkillsRootPath = SANDBOX_BUILTIN_SKILLS_ROOT_PATH;

    return {
      ...context,
      skillScanDirectories: [
        ...context.skillScanDirectories,
        ...sources.map((source) => `${builtinSkillsRootPath}/${source.name}`)
      ]
    };
  };

/**
 * 在入队前于 HTTP 侧（如持有本地内置 Skill 文件的 `pro/admin` 容器）执行 `skillEdit` 沙箱前置准备动作，
 * 将内置 Skill 文件同步至远端 OpenSandbox 并返回可跨进程序列化的 `skillScanDirectories`。
 */
export async function preRunSkillEditSandboxPrepareActions({
  skillId,
  chatId,
  prepareActions
}: {
  skillId: string;
  chatId: string;
  prepareActions: AgentSandboxPrepareAction[];
}): Promise<string[]> {
  if (prepareActions.length === 0) {
    return [];
  }

  const sandboxId = getRunningSandboxId({
    sourceType: ChatSourceTypeEnum.skillEdit,
    sourceId: skillId,
    userId: ChatSourceTypeEnum.skillEdit
  });

  return withAgentSandboxLease({
    sandboxId,
    label: `skill-edit:prepare-actions:${sandboxId}`,
    fn: async (lease) => {
      const sandboxContext = await prepareAgentSandboxRuntime({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        userId: ChatSourceTypeEnum.skillEdit,
        chatId
      });
      try {
        lease?.assertValid();
        const prepared = await prepareSandbox(
          {
            ...sandboxContext,
            sandbox: sandboxContext.sandboxClient.opensandbox,
            lease,
            deployedSkillVersions: [],
            skillInfos: [],
            skillScanDirectories: []
          },
          ...prepareActions
        );
        return Array.from(new Set(prepared.skillScanDirectories.filter(Boolean)));
      } finally {
        await disconnectSandbox(sandboxContext.sandboxClient.opensandbox);
      }
    }
  });
}

/**
 * 构造仅向 Worker 侧沙箱扫描上下文追加 `skillScanDirectories` 的轻量 prepare action
 * （配合 `preRunSkillEditSandboxPrepareActions` 完成跨进程无缝衔接）。
 */
export const createRegisterSkillScanDirectoriesAction = (
  directories: readonly string[]
): AgentSandboxPrepareAction => {
  const uniqueDirs = Array.from(new Set(directories.filter(Boolean)));
  return async (context) => {
    if (uniqueDirs.length === 0) return context;
    return {
      ...context,
      skillScanDirectories: Array.from(new Set([...context.skillScanDirectories, ...uniqueDirs]))
    };
  };
};

const scanEditDebugSkillInfos: AgentSandboxPrepareAction = async (context) => ({
  ...context,
  skillInfos: await getAgentSkillInfos({
    sandbox: context.sandbox,
    skillDirectories: [context.workDirectory, ...context.skillScanDirectories]
  })
});

const injectSelectedSkillFiles =
  ({
    tmbId,
    hasVerifiedMember,
    isAnonymousVisitor,
    skillIds,
    selectedSkills
  }: {
    tmbId: string;
    hasVerifiedMember?: boolean;
    isAnonymousVisitor?: boolean;
    skillIds: string[];
    selectedSkills?: SelectedAgentSkillItemType[];
  }): AgentSandboxPrepareAction =>
  async (context) => {
    const skills = await loadWorkflowSkillResources({
      skillIds,
      tmbId,
      hasVerifiedMember,
      isAnonymousVisitor
    });
    const deployedSkillVersions = await injectAgentSkillFilesToSandbox({
      sandbox: context.sandbox,
      skills,
      workDirectory: context.workspaceRoot ?? context.workDirectory,
      signal: context.lease?.signal
    });
    const selectedSkillMap = new Map(selectedSkills?.map((skill) => [skill.skillId, skill]) || []);

    return {
      ...context,
      deployedSkillVersions: deployedSkillVersions.map((version) => {
        const selectedSkill = version.skillId ? selectedSkillMap.get(version.skillId) : undefined;

        return {
          ...version,
          ...(selectedSkill
            ? {
                name: selectedSkill.name,
                description: selectedSkill.description,
                avatar: selectedSkill.avatar
              }
            : {})
        };
      })
    };
  };

const runSelectedSkillEntrypoints: AgentSandboxPrepareAction = async (context) => {
  if (context.deployedSkillVersions.length > 0) {
    await runAgentSkillVersionEntrypoints({
      sandbox: context.sandbox,
      versions: context.deployedSkillVersions
    });
  }
  return context;
};

const scanSelectedSkillInfos: AgentSandboxPrepareAction = async (context) => {
  const skillDirectories = [
    ...context.deployedSkillVersions.map(({ targetDir }) => targetDir),
    ...context.skillScanDirectories
  ];
  const skillInfos =
    skillDirectories.length > 0
      ? await getAgentSkillInfos({
          sandbox: context.sandbox,
          skillDirectories,
          deployedSkillVersions: context.deployedSkillVersions
        })
      : [];
  return {
    ...context,
    skillInfos
  };
};
