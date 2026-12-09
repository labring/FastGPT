import { AppTypeEnum } from '../../core/app/constants';

export enum PublishChannelEnum {
  share = 'share',
  iframe = 'iframe',
  apikey = 'apikey',
  mcp = 'mcp',
  feishu = 'feishu',
  dingtalk = 'dingtalk',
  wecom = 'wecom',
  wecomWebsocket = 'wecom_websocket',
  officialAccount = 'official_account',
  wechat = 'wechat',
  playground = 'playground'
}

/** 支持通过应用内 OutLink 发布为单应用 MCP 的应用类型。 */
export const McpOutLinkAppTypes: readonly AppTypeEnum[] = [
  AppTypeEnum.simple,
  AppTypeEnum.workflow,
  AppTypeEnum.workflowTool
];
