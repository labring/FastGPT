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
  classifyQuestion = 13,
  extract = 14,
  questionGuide = 15,
  contextCompress = 16,
  toolResponseCompress = 17,
  fileCompress = 18,
  embedding = 19,
  rerank = 20,
  queryExtension = 21,
  queryExtensionEmbedding = 22,
  imageCaption = 23,
  chunkSelection = 24,
  toolFee = 25,
  toolModel = 26,
  pdfParse = 27,
  agentHelper = 28,
  optimizePrompt = 29,
  codeCopilot = 30,
  workflowBuilder = 31,
  synonymRebuild = 32,
  tts = 33,
  stt = 34,
  chatTitle = 35
}

/** 分类字典同时约束写入、筛选和二级联动。 */
export const usageSubcategories = {
  appRun: ['online', 'api', 'share', 'cronJob', 'mcp', 'publish'],
  buildAssist: ['agentV2', 'workflow', 'skill'],
  debug: ['appChat', 'node', 'skill', 'appTool', 'systemTool', 'httpTool', 'mcpTool'],
  evaluation: ['evaluation'],
  dataset: ['searchTest', 'training', 'preview', 'rebuild'],
  tts: [],
  stt: [],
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
export const teamUsageSubcategories = teamUsageCategories.flatMap((category) => [
  ...usageSubcategories[category]
]);
export type UsageCategory = keyof typeof usageSubcategories;
export type UsageSubcategory = (typeof usageSubcategories)[UsageCategory][number];

export const runChannels = {
  fastgpt: 'online',
  api: 'api',
  shareLink: 'share',
  share: 'share',
  cronJob: 'cronJob',
  mcp: 'mcp',
  mcp_publish: 'mcp',
  wechat: 'publish',
  wecom: 'publish',
  feishu: 'publish',
  dingtalk: 'publish',
  official_account: 'publish'
} as const satisfies Partial<Record<UsageSourceEnum, UsageSubcategory>>;

export const usageLabels = {
  appRun: i18nT('account_usage:category_appRun'),
  buildAssist: i18nT('account_usage:category_buildAssist'),
  debug: i18nT('account_usage:category_debug'),
  evaluation: i18nT('account_usage:category_evaluation'),
  dataset: i18nT('account_usage:category_dataset'),
  tts: i18nT('account_usage:category_tts'),
  stt: i18nT('account_usage:category_stt'),
  platform: i18nT('account_usage:category_platform'),
  online: i18nT('account_usage:category_online'),
  api: i18nT('account_usage:category_api'),
  share: i18nT('account_usage:category_share'),
  cronJob: i18nT('account_usage:category_cronJob'),
  mcp: i18nT('account_usage:category_mcp'),
  publish: i18nT('account_usage:category_publish'),
  agentV2: i18nT('account_usage:category_agentV2'),
  workflow: i18nT('account_usage:category_workflow'),
  skill: i18nT('account_usage:category_skill'),
  appChat: i18nT('account_usage:category_appChat'),
  node: i18nT('account_usage:category_node'),
  appTool: i18nT('account_usage:category_appTool'),
  systemTool: i18nT('account_usage:category_systemTool'),
  httpTool: i18nT('account_usage:category_httpTool'),
  mcpTool: i18nT('account_usage:category_mcpTool'),
  searchTest: i18nT('account_usage:category_searchTest'),
  training: i18nT('account_usage:category_training'),
  preview: i18nT('account_usage:category_preview'),
  rebuild: i18nT('account_usage:category_rebuild'),
  chatTitle: i18nT('account_usage:category_chatTitle')
} satisfies Record<UsageCategory | UsageSubcategory, string>;

export const formatUsageSource = (
  {
    usageCategory,
    usageSubcategory,
    source
  }: {
    usageCategory?: UsageCategory;
    usageSubcategory?: UsageSubcategory;
    source: string;
  },
  translate: (key: string) => string
) => {
  if (!usageCategory) return translate(getUsageSourceLabel(source));
  const label = translate(usageLabels[usageCategory]);
  return usageSubcategory && usageSubcategory !== usageCategory
    ? [label, translate(usageLabels[usageSubcategory])].join(' / ')
    : label;
};
