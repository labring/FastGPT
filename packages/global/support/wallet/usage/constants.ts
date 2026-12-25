import { i18nT } from '../../../common/i18n/utils';

export enum UsageSourceEnum {
  fastgpt = 'fastgpt',
  api = 'api',
  shareLink = 'shareLink',
  training = 'training',
  cronJob = 'cronJob',
  share = 'share',
  wecom = 'wecom',
  wechat = 'wechat',
  feishu = 'feishu',
  dingtalk = 'dingtalk',
  official_account = 'official_account',
  pdfParse = 'pdfParse',
  mcp = 'mcp',
  mcpPublish = 'mcp_publish',
  plugin = 'plugin',
  evaluation = 'evaluation',
  optimize_prompt = 'optimize_prompt',
  code_copilot = 'code_copilot',
  assist_generate_skill = 'assist_generate_skill'
}

export const UsageSourceMap = {
  [UsageSourceEnum.fastgpt]: {
    label: i18nT('common:core.chat.logs.online')
  },
  [UsageSourceEnum.api]: {
    label: 'API'
  },
  [UsageSourceEnum.shareLink]: {
    label: i18nT('common:core.chat.logs.free_login')
  },
  [UsageSourceEnum.training]: {
    label: i18nT('common:dataset.Training Name')
  },
  [UsageSourceEnum.cronJob]: {
    label: i18nT('common:cron_job_run_app')
  },
  [UsageSourceEnum.feishu]: {
    label: i18nT('account_usage:feishu')
  },
  [UsageSourceEnum.official_account]: {
    label: i18nT('account_usage:official_account')
  },
  [UsageSourceEnum.share]: {
    label: i18nT('account_usage:share')
  },
  [UsageSourceEnum.wecom]: {
    label: i18nT('account_usage:wecom')
  },
  [UsageSourceEnum.wechat]: {
    label: i18nT('account_usage:wechat')
  },
  [UsageSourceEnum.dingtalk]: {
    label: i18nT('account_usage:dingtalk')
  },
  [UsageSourceEnum.pdfParse]: {
    label: i18nT('account_usage:pdf_parse')
  },
  [UsageSourceEnum.mcp]: {
    label: i18nT('account_usage:mcp')
  },
  [UsageSourceEnum.mcpPublish]: {
    label: i18nT('account_usage:mcp_publish')
  },
  [UsageSourceEnum.plugin]: {
    label: i18nT('account_usage:plugin')
  },
  [UsageSourceEnum.evaluation]: {
    label: i18nT('account_usage:evaluation')
  },
  [UsageSourceEnum.optimize_prompt]: {
    label: i18nT('common:support.wallet.usage.Optimize Prompt')
  },
  [UsageSourceEnum.code_copilot]: {
    label: i18nT('common:support.wallet.usage.Code Copilot')
  },
  [UsageSourceEnum.assist_generate_skill]: {
    label: i18nT('common:support.wallet.usage.Assist Generate Skill')
  }
};

/** 获取使用来源展示文案键；未识别或跨版本未知来源统一回退为通用未知文案。 */
export const getUsageSourceLabel = (source?: string): string => {
  if (source && Object.hasOwn(UsageSourceMap, source)) {
    return UsageSourceMap[source as UsageSourceEnum].label;
  }
  return i18nT('common:UnKnow');
};

export enum UsageItemTypeEnum {
  training_vector = 1,
  training_qa = 2,
  training_autoIndex = 3,
  training_imageIndex = 4,
  training_paragraph = 5,
  training_imageParse = 6,
  evaluation_generateAnswer = 7,
  evaluation_answerAccuracy = 8,
  training_audioParse = 9,
  training_videoParse = 10,
  chat = 11,
  agentCall = 12,
  contextCompress = 13,
  toolResponseCompress = 14,
  classifyQuestion = 15,
  extract = 16,
  datasetSearch = 17,
  embedding = 18,
  rerank = 19,
  queryExtension = 20,
  queryExtensionEmbedding = 21,
  chunkSelection = 22,
  imageCaption = 23,
  toolCall = 24,
  appCall = 25,
  questionGuide = 26,
  workflowSummary = 27,
  pdfParse = 28,
  tts = 29,
  stt = 30,
  chatTitle = 31
}

/** 类别与业务场景的唯一映射，写入和筛选共用。 */
export const usageScenes = {
  appRun: ['appUsage'],
  buildAssist: [
    'promptOptimization',
    'codeCopilot',
    'agentHelper',
    'workflowBuilder',
    'skillGenerate'
  ],
  debug: ['app', 'node', 'skill', 'tool'],
  evaluation: ['evaluation'],
  dataset: ['searchTest', 'training', 'indexBuild', 'fileParse'],
  tts: ['tts'],
  stt: ['stt'],
  platform: ['chatTitle']
} as const;
export const teamUsageCategories = [
  'appRun',
  'buildAssist',
  'debug',
  'evaluation',
  'dataset',
  'tts',
  'stt'
] as const;
export const teamUsageScenes = teamUsageCategories.flatMap((category) => [
  ...usageScenes[category]
]);
export type UsageCategory = keyof typeof usageScenes;
export type UsageScene = (typeof usageScenes)[UsageCategory][number];

export const runChannels = {
  fastgpt: 'web',
  api: 'api',
  shareLink: 'share',
  share: 'share',
  cronJob: 'cronJob',
  mcp: 'mcp',
  mcp_publish: 'mcp_publish',
  wechat: 'wechat',
  wecom: 'wecom',
  feishu: 'feishu',
  dingtalk: 'dingtalk',
  official_account: 'official_account',
  plugin: 'plugin'
} as const satisfies Partial<Record<UsageSourceEnum, string>>;

export const usageChannels = ['internal', ...new Set(Object.values(runChannels))] as const;
export const usageObjectTypes = [
  'app',
  'skill',
  'dataset',
  'tool',
  'evaluation',
  'platform'
] as const;

export const usageLabels = {
  appRun: i18nT('account_usage:category_appRun'),
  buildAssist: i18nT('account_usage:category_buildAssist'),
  debug: i18nT('account_usage:category_debug'),
  evaluation: i18nT('account_usage:category_evaluation'),
  dataset: i18nT('account_usage:category_dataset'),
  tts: i18nT('account_usage:category_tts'),
  stt: i18nT('account_usage:category_stt'),
  platform: i18nT('account_usage:category_platform'),
  appUsage: i18nT('account_usage:category_appUsage'),
  promptOptimization: i18nT('account_usage:category_promptOptimization'),
  codeCopilot: i18nT('account_usage:category_codeCopilot'),
  agentHelper: i18nT('account_usage:category_agentHelper'),
  workflowBuilder: i18nT('account_usage:category_workflowBuilder'),
  skillGenerate: i18nT('account_usage:category_skillGenerate'),
  app: i18nT('account_usage:category_app'),
  node: i18nT('account_usage:category_node'),
  skill: i18nT('account_usage:category_skill'),
  tool: i18nT('account_usage:category_tool'),
  searchTest: i18nT('account_usage:category_searchTest'),
  training: i18nT('account_usage:category_training'),
  indexBuild: i18nT('account_usage:category_indexBuild'),
  fileParse: i18nT('account_usage:category_fileParse'),
  chatTitle: i18nT('account_usage:category_chatTitle')
} satisfies Record<UsageCategory | UsageScene, string>;

export const channelLabels = {
  internal: i18nT('account_usage:channel_internal'),
  web: i18nT('account_usage:channel_web'),
  api: UsageSourceMap.api.label,
  share: UsageSourceMap.share.label,
  cronJob: UsageSourceMap.cronJob.label,
  mcp: UsageSourceMap.mcp.label,
  mcp_publish: UsageSourceMap.mcp_publish.label,
  wechat: UsageSourceMap.wechat.label,
  wecom: UsageSourceMap.wecom.label,
  feishu: UsageSourceMap.feishu.label,
  dingtalk: UsageSourceMap.dingtalk.label,
  official_account: UsageSourceMap.official_account.label,
  plugin: UsageSourceMap.plugin.label
} satisfies Record<(typeof usageChannels)[number], string>;

export const chargeLabels = {
  training_vector: i18nT('account_usage:charge_training_vector'),
  training_qa: i18nT('account_usage:charge_training_qa'),
  training_autoIndex: i18nT('account_usage:charge_training_autoIndex'),
  training_imageIndex: i18nT('account_usage:charge_training_imageIndex'),
  training_paragraph: i18nT('account_usage:charge_training_paragraph'),
  training_imageParse: i18nT('account_usage:charge_training_imageParse'),
  training_audioParse: i18nT('account_usage:audio_parse'),
  training_videoParse: i18nT('account_usage:video_parse'),
  evaluation_generateAnswer: i18nT('account_usage:charge_evaluation_generateAnswer'),
  evaluation_answerAccuracy: i18nT('account_usage:charge_evaluation_answerAccuracy'),
  chat: i18nT('account_usage:charge_chat'),
  agentCall: i18nT('account_usage:charge_agentCall'),
  contextCompress: i18nT('account_usage:charge_contextCompress'),
  toolResponseCompress: i18nT('account_usage:charge_toolResponseCompress'),
  classifyQuestion: i18nT('account_usage:charge_classifyQuestion'),
  extract: i18nT('account_usage:charge_extract'),
  datasetSearch: i18nT('account_usage:charge_datasetSearch'),
  embedding: i18nT('account_usage:charge_embedding'),
  rerank: i18nT('account_usage:charge_rerank'),
  queryExtension: i18nT('account_usage:charge_queryExtension'),
  queryExtensionEmbedding: i18nT('account_usage:charge_queryExtensionEmbedding'),
  chunkSelection: i18nT('account_usage:charge_chunkSelection'),
  imageCaption: i18nT('account_usage:charge_imageCaption'),
  toolCall: i18nT('account_usage:charge_toolCall'),
  appCall: i18nT('account_usage:charge_appCall'),
  questionGuide: i18nT('account_usage:charge_questionGuide'),
  workflowSummary: i18nT('account_usage:charge_workflowSummary'),
  pdfParse: i18nT('account_usage:charge_pdfParse'),
  tts: i18nT('account_usage:charge_tts'),
  stt: i18nT('account_usage:charge_stt'),
  chatTitle: i18nT('account_usage:charge_chatTitle')
} satisfies Record<keyof typeof UsageItemTypeEnum, string>;

export const usageTimeFormat = 'YYYY/MM/DD HH:mm:ss';

export const usageTypeSeparator = '-';

export const formatUsageType = (
  {
    usageCategory,
    usageScene,
    source
  }: {
    usageCategory?: UsageCategory;
    usageScene?: UsageScene;
    source: string;
  },
  translate: (key: string) => string
) => {
  if (!usageCategory) return translate(getUsageSourceLabel(source));
  const label = translate(usageLabels[usageCategory]);
  return usageScene && usageScene !== usageCategory
    ? [label, translate(usageLabels[usageScene])].join(usageTypeSeparator)
    : label;
};

/** 仅用于汇总明细，不参与模型查找或计价。 */
export const MULTIPLE_USAGE_MODELS = '__multiple__';
export const isUsageSummary = (itemType?: number) =>
  itemType === UsageItemTypeEnum.workflowSummary ||
  itemType === UsageItemTypeEnum.appCall ||
  itemType === UsageItemTypeEnum.toolCall ||
  itemType === UsageItemTypeEnum.evaluation_generateAnswer;
