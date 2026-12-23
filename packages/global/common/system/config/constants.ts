export enum SystemConfigsTypeEnum {
  fastgpt = 'fastgpt',
  fastgptPro = 'fastgptPro',
  /** @deprecated 历史开发期记录；Pro ENV 现存于 system_instance_configs 的 proEnv scope。 */
  proEnv = 'proEnv',
  subPlans = 'subPlans',
  langfuse = 'langfuse',
  systemMsgModal = 'systemMsgModal',
  license = 'license',
  operationalAd = 'operationalAd',
  activityAd = 'activityAd',
  instanceId = 'instanceId',
  modelStatusProbe = 'modelStatusProbe',
  moderationPolicy = 'moderationPolicy'
}
