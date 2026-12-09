import { createAgentLogsService, type AgentLogsService } from '../domain/agent/agent-logs-service';
import { createAgentService, type AgentService } from '../domain/agent/agent-service';
import {
  createAgentVersionService,
  type AgentVersionService
} from '../domain/agent/agent-version-service';
import { resolveEffectiveAuth } from '../domain/auth/auth-resolver';
import { createAuthService, type AuthService } from '../domain/auth/auth-service';
import { buildCapabilitySummary } from '../domain/auth/capability';
import { createDatasetProbeHandler } from '../domain/auth/probe/dataset-probe';
import { createOpenApiHealthProbeHandler } from '../domain/auth/probe/openapi-health-probe';
import { runWhoamiProbeChain } from '../domain/auth/probe/probe-chain';
import { createTokenLoginProbeHandler } from '../domain/auth/probe/token-login-probe';
import { createWhoamiProbeHandler } from '../domain/auth/probe/whoami-probe';
import { createApiKeyLoginStrategy } from '../domain/auth/strategies/api-key-login';
import { createOAuthLoginStrategy } from '../domain/auth/strategies/oauth-login';
import { createPasswordLoginStrategy } from '../domain/auth/strategies/password-login';
import { createTokenLoginStrategy } from '../domain/auth/strategies/token-login';
import { createSessionAwareClient } from '../domain/auth/session-client';
import {
  createAuthResolutionCheck,
  createConfigCheck,
  createIdentityProbeCheck,
  createRuntimeCheck,
  createSecretStoreCheck,
  createServerConnectivityCheck
} from '../domain/doctor/checks/doctor-check';
import { createDoctorService, type DoctorService } from '../domain/doctor/doctor-service';
import {
  createDatasetCollectionService,
  type DatasetCollectionService
} from '../domain/dataset/collection-service';
import { createDatasetDataService, type DatasetDataService } from '../domain/dataset/data-service';
import { createDatasetService, type DatasetService } from '../domain/dataset/dataset-service';
import { createFileService, type FileService } from '../domain/file/file-service';
import { createChatService, type ChatService } from '../domain/chat/chat-service';
import { createModelService, type ModelService } from '../domain/model/model-service';
import { createProfileService, type ProfileService } from '../domain/profile/profile-service';
import {
  createPlatformSkillService,
  type PlatformSkillService
} from '../domain/skill/platform-skill-service';
import { createHttpToolService, type HttpToolService } from '../domain/tool/http-tool-service';
import { createMcpToolService, type McpToolService } from '../domain/tool/mcp-tool-service';
import {
  createToolFolderService,
  type ToolFolderService
} from '../domain/tool/tool-folder-service';
import {
  createWorkflowLocalService,
  type WorkflowLocalService
} from '../domain/workflow/workflow-local-service';
import {
  createWorkflowSyncService,
  type WorkflowSyncService
} from '../domain/workflow/workflow-sync-service';
import { createWorkflowTemplateLoader } from '../infra/workflow/template-loader';
import {
  createFileConfigRepository,
  resolveConfigDir,
  type ConfigRepository
} from '../infra/config/config-repository';
import { createNodeFileIoAdapter, type FileIoAdapter } from '../infra/fs/file-io';
import { createFastGptHttpClient, type HttpClientFactory } from '../infra/http/fastgpt-http-client';
import { readJsonInput } from '../infra/input/json-input';
import { createDefaultSecretStore } from '../infra/secrets/secret-store';
import type { SecretStore } from '../infra/secrets/types';
import { createTempFileCaptchaPreviewer } from '../infra/ui/captcha-preview';
import { startOAuthLoopbackServer } from '../infra/oauth/loopback-server';
import { openExternalFile, openExternalUrl } from '../infra/ui/external-opener';
import { createClackPrompter, createNonTtyPrompter, type Prompter } from '../infra/ui/prompter';
import { getCliVersion, type CliFetchFn, type CliFormat } from '../shared/types';

export type CliRuntimeDeps = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  explicitJson?: boolean;
  format: CliFormat;
  quiet: boolean;
  fetchFn: CliFetchFn;
  secretStore?: SecretStore;
  configRepo?: ConfigRepository;
  prompter?: Prompter;
  readStdin: () => Promise<string>;
  openExternal?: (targetPath: string) => Promise<boolean>;
  openExternalUrl?: (
    targetUrl: string,
    options?: { allowInsecureHttp?: boolean }
  ) => Promise<boolean>;
  stdout: (value: string) => void;
  stderr: (value: string) => void;
};

export type CliContainer = {
  readonly env: NodeJS.ProcessEnv;
  readonly configRepo: ConfigRepository;
  readonly secretStore: SecretStore;
  readonly prompter: Prompter;
  readonly fileIo: FileIoAdapter;
  readonly readStdin: () => Promise<string>;
  readonly fetchFn: CliFetchFn;
  readonly createHttpClient: HttpClientFactory;
  readonly authService: AuthService;
  readonly profileService: ProfileService;
  readonly doctorService: DoctorService;
  readonly datasetService: DatasetService;
  readonly datasetCollectionService: DatasetCollectionService;
  readonly datasetDataService: DatasetDataService;
  readonly fileService: FileService;
  readonly agentService: AgentService;
  readonly agentVersionService: AgentVersionService;
  readonly agentLogsService: AgentLogsService;
  readonly chatService: ChatService;
  readonly modelService: ModelService;
  readonly platformSkillService: PlatformSkillService;
  readonly toolFolderService: ToolFolderService;
  readonly mcpToolService: McpToolService;
  readonly httpToolService: HttpToolService;
  readonly workflowLocalService: WorkflowLocalService;
  readonly workflowSyncService: WorkflowSyncService;
  readonly readJsonInput: (params: { file?: string; stdin?: boolean }) => Promise<unknown>;
  readonly stdout: (value: string) => void;
  readonly stderr: (value: string) => void;
};

/**
 * 组合根（Composition Root）：统一装配基础设施适配器、策略集合、责任链与领域服务。
 */
export function createCliContainer(deps: CliRuntimeDeps): CliContainer {
  const cliVersion = getCliVersion();
  const configDir = resolveConfigDir(deps.env);
  const configRepo = deps.configRepo ?? createFileConfigRepository({ configDir });

  const secretStore =
    deps.secretStore ??
    createDefaultSecretStore({
      configDir,
      env: deps.env,
      onFallbackWarning: (reason) => {
        if (!deps.quiet && deps.format === 'text') {
          deps.stderr(`Warning: ${reason}`);
        }
      }
    });

  const prompter =
    deps.prompter ??
    (deps.isTTY && !deps.explicitJson
      ? createClackPrompter()
      : createNonTtyPrompter(
          deps.explicitJson
            ? 'Interactive prompts are disabled when --format json is specified.'
            : undefined
        ));

  const createHttpClient: HttpClientFactory = ({
    baseUrl,
    insecure,
    caCertPath,
    profileName,
    profileBaseUrl
  }) => {
    const client = createFastGptHttpClient({
      baseUrl,
      cliVersion,
      fetchFn: deps.fetchFn,
      insecure,
      caCertPath
    });
    return profileName
      ? createSessionAwareClient({ client, profileName, profileBaseUrl, configRepo, secretStore })
      : client;
  };

  const probeHandlers = [
    createWhoamiProbeHandler(),
    createTokenLoginProbeHandler(),
    createOpenApiHealthProbeHandler(),
    createDatasetProbeHandler()
  ];

  const effectiveOpenExternalUrl = deps.openExternalUrl ?? openExternalUrl;

  const loginStrategies = [
    createOAuthLoginStrategy({
      startLoopbackServer: startOAuthLoopbackServer,
      openExternalUrl: effectiveOpenExternalUrl
    }),
    createPasswordLoginStrategy(),
    createApiKeyLoginStrategy(),
    createTokenLoginStrategy()
  ];

  const captchaPreviewer = createTempFileCaptchaPreviewer({
    openExternal: deps.openExternal ?? openExternalFile
  });

  const authService = createAuthService({
    configRepo,
    secretStore,
    createHttpClient,
    probeHandlers,
    loginStrategies,
    env: deps.env,
    prompter,
    readStdin: deps.readStdin,
    captchaPreviewer,
    openExternalUrl: effectiveOpenExternalUrl,
    stderr: deps.stderr
  });

  const profileService = createProfileService({
    configRepo,
    env: deps.env
  });

  const doctorService = createDoctorService({
    checks: [
      createRuntimeCheck(),
      createConfigCheck(),
      createAuthResolutionCheck(),
      createSecretStoreCheck(),
      createServerConnectivityCheck(),
      createIdentityProbeCheck()
    ],
    configRepo,
    secretStore,
    createHttpClient,
    authPort: {
      resolveAuth: ({ global, existingConfig }) =>
        resolveEffectiveAuth({
          options: global,
          env: deps.env,
          configRepo,
          secretStore,
          existingConfig
        }),
      probeIdentity: async ({ client, auth }) => {
        const probe = await runWhoamiProbeChain({
          handlers: probeHandlers,
          client,
          auth
        });
        return {
          source: probe.source,
          authType: probe.authType,
          apiKeyType: probe.apiKeyType,
          sessionExpiresAt:
            probe.detail?.authType === 'token' ? probe.detail.session.expiresAt : undefined,
          apiKeyRemainingPoints:
            probe.detail?.authType === 'apikey'
              ? probe.detail.apiKey.limit.remainingPoints
              : undefined,
          apiKeyExpiredTime:
            probe.detail?.authType === 'apikey' ? probe.detail.apiKey.limit.expiredTime : undefined,
          warnings: probe.warnings
        };
      },
      summarizeCapabilities: ({ probe, resolved }) => buildCapabilitySummary({ probe, resolved })
    }
  });

  const fileIo = createNodeFileIoAdapter({ cwd: deps.cwd });

  const datasetService = createDatasetService();
  const datasetCollectionService = createDatasetCollectionService();
  const datasetDataService = createDatasetDataService();
  const workflowTemplateLoader = createWorkflowTemplateLoader({ fileIo });
  const workflowLocalService = createWorkflowLocalService({
    fileIo,
    templateLoader: workflowTemplateLoader,
    env: deps.env,
    prompter,
    readStdin: deps.readStdin
  });
  const workflowSyncService = createWorkflowSyncService({
    fileIo,
    templateLoader: workflowTemplateLoader,
    env: deps.env,
    readStdin: deps.readStdin
  });

  return {
    env: deps.env,
    configRepo,
    secretStore,
    prompter,
    fileIo,
    readStdin: deps.readStdin,
    fetchFn: deps.fetchFn,
    createHttpClient,
    authService,
    profileService,
    doctorService,
    datasetService,
    datasetCollectionService,
    datasetDataService,
    fileService: createFileService(),
    agentService: createAgentService(),
    agentVersionService: createAgentVersionService(),
    agentLogsService: createAgentLogsService(),
    chatService: createChatService(),
    modelService: createModelService(),
    platformSkillService: createPlatformSkillService(),
    toolFolderService: createToolFolderService(),
    mcpToolService: createMcpToolService(),
    httpToolService: createHttpToolService(),
    workflowLocalService,
    workflowSyncService,
    readJsonInput: (params) =>
      readJsonInput({ ...params, cwd: deps.cwd, readStdin: deps.readStdin }),
    stdout: deps.stdout,
    stderr: deps.stderr
  };
}
