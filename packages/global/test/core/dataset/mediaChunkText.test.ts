import { describe, expect, it } from 'vitest';
import {
  formatMediaChunkText,
  formatMediaSecondsToTime,
  parseDatasetDataMediaMeta,
  splitMediaChunkText
} from '@fastgpt/global/core/dataset/utils';

describe('media chunk title/body helpers', () => {
  it('round-trips canonical media chunk text with title and multiline body', () => {
    const q = formatMediaChunkText({
      startTime: '00:00',
      endTime: '00:26',
      title: '  会议准备与等待  ',
      content: '应该没了吧。\n画面：浏览器页面'
    });
    expect(q).toBe('[00:00 - 00:26] 会议准备与等待\n应该没了吧。\n画面：浏览器页面');

    const split = splitMediaChunkText(q, { title: '会议准备与等待' });
    expect(split).toEqual({
      title: '会议准备与等待',
      content: '应该没了吧。\n画面：浏览器页面'
    });
  });

  it('handles cleared title and preserves immutable time header', () => {
    const q = formatMediaChunkText({
      startTime: '01:25',
      endTime: '02:25',
      title: '',
      content: '仅正文内容'
    });
    expect(q).toBe('[01:25 - 02:25]\n仅正文内容');

    const split = splitMediaChunkText(q, { title: '' });
    expect(split).toEqual({
      title: '',
      content: '仅正文内容'
    });
  });

  it('strips tampered timestamp header line when recomposing with authoritative metadata', () => {
    const meta = parseDatasetDataMediaMeta({
      startSeconds: 26,
      endSeconds: 85,
      startTime: '00:26',
      endTime: '01:25',
      title: '开场介绍'
    });
    expect(meta).toBeDefined();

    const body = splitMediaChunkText('[99:99 - 99:99] 篡改时间\n保留的正文', meta).content;
    const recomposed = formatMediaChunkText({
      startTime: meta!.startTime,
      endTime: meta!.endTime,
      title: '新标题',
      content: body
    });
    expect(recomposed).toBe('[00:26 - 01:25] 新标题\n保留的正文');
  });

  it('preserves full text when legacy media chunk lacks a timestamp header line', () => {
    const split = splitMediaChunkText('没有时间戳首行的旧分块文本', { title: '原章节标题' });
    expect(split).toEqual({
      title: '原章节标题',
      content: '没有时间戳首行的旧分块文本'
    });
  });

  it('formats non-negative media seconds as mm:ss or hh:mm:ss', () => {
    expect(formatMediaSecondsToTime(-5)).toBe('00:00');
    expect(formatMediaSecondsToTime(135.9)).toBe('02:15');
    expect(formatMediaSecondsToTime(3723)).toBe('01:02:03');
  });
});
