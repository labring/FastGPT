export enum TimerIdEnum {
  checkExpiredFiles = 'checkExpiredFiles',
  checkInvalidDatasetData = 'checkInvalidDatasetData',
  clearExpiredSubPlan = 'clearExpiredSubPlan',
  updateStandardPlan = 'updateStandardPlan',
  scheduleTriggerApp = 'scheduleTriggerApp',
  notification = 'notification',

  clearExpiredRawTextBuffer = 'clearExpiredRawTextBuffer',
  clearExpiredDatasetImage = 'clearExpiredDatasetImage',
  recordTeamQPM = 'recordTeamQPM',
  auditLogCleanup = 'auditLogCleanup',
  chatHistoryCleanup = 'chatHistoryCleanup',
  stopInactiveSandboxes = 'stopInactiveSandboxes',
  archiveInactiveSandboxes = 'archiveInactiveSandboxes',
  recoverStaleSandboxOperations = 'recoverStaleSandboxOperations',
  reconcileOrphanSandboxResources = 'reconcileOrphanSandboxResources',
  enterpriseAuthTaskCleanup = 'enterpriseAuthTaskCleanup',
  accountCancellationReminder = 'accountCancellationReminder',
  accountCancellationFinalize = 'accountCancellationFinalize',
  /** 纠正长时间卡在 generating 的会话状态 */
  /** 全局模型状态探测，避免多实例重复调用供应商接口 */
  modelStatusProbe = 'modelStatusProbe',
  /** 定时从插件市场增量同步模型预设 */
  syncModelPreset = 'syncModelPreset'
}

export enum LockNotificationEnum {
  NotificationExpire = 'notification_expire',
  NotificationFreeClean = 'notification_free_clean',
  NotificationLackOfPoints = 'notification_lack_of_points'
}

export type LockType = `${LockNotificationEnum}`;

// add a new type enum example:
// export enum ExampleLockEnum {
//    ExampleLockType1 = 'example_lock_type1'
// }
//
// export type LockType = `${NotificationLockEnum}` | `${ExampleLockEnum}`
