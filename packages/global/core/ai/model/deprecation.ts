import { formatDateWithOffset } from '../../../common/time/fixedOffset';

/** 下架日、预警日和通知日都按东八区日历计算，与服务器和浏览器的本地时区无关。 */
export const MODEL_DEPRECATION_OFFSET = '+08:00';
export const MODEL_DEPRECATION_WARNING_DAYS = 60;
export const MODEL_DEPRECATION_REMINDER_DAYS = 30;
export const MODEL_DEPRECATION_DAY_MS = 24 * 60 * 60 * 1000;

/** 输入为日期或带时区的绝对时间，返回下架计划使用的日历日期。 */
export const formatDeprecationDate = (time: Date | string) =>
  formatDateWithOffset({ time, offset: MODEL_DEPRECATION_OFFSET, format: 'YYYY-MM-DD' });

/** 同一日期的表单输入和 JSON 导出时间都落在东八区当天零点。 */
export const getDeprecationDayStart = (time: Date | string) =>
  new Date(`${formatDeprecationDate(time)}T00:00:00${MODEL_DEPRECATION_OFFSET}`);

/** D-0 表示下架当天。先取两个日历日的零点，避免跨日时按不足 24 小时少算一天。 */
export const getDeprecationDaysRemaining = (
  plannedDeprecationAt: Date | string,
  now = new Date()
) =>
  (getDeprecationDayStart(plannedDeprecationAt).getTime() - getDeprecationDayStart(now).getTime()) /
  MODEL_DEPRECATION_DAY_MS;
