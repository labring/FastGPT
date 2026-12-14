import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@/pageComponents/account/TeamSelector', () => ({
  default: () => React.createElement('div', { 'data-testid': 'team-selector' }, 'team-selector')
}));

import { MemberPendingPanel } from '@/pageComponents/account/cancel/MemberPendingPanel';

describe('MemberPendingPanel', () => {
  it('renders pending, finalizing, and neutral unknown team cancellation copy while keeping team switcher', () => {
    const pendingHtml = renderToStaticMarkup(
      React.createElement(MemberPendingPanel, {
        teamName: 'Team A',
        status: 'pending',
        scheduledCancelAt: '2026-09-01T00:00:00.000Z'
      })
    );
    expect(pendingHtml).toContain('account_info:account_cancellation_team_pending_desc');
    expect(pendingHtml).toContain('account_info:account_cancellation_team_scheduled_at');
    expect(pendingHtml).toContain('data-testid="team-selector"');

    const finalizingHtml = renderToStaticMarkup(
      React.createElement(MemberPendingPanel, {
        teamName: 'Team A',
        status: 'finalizing'
      })
    );
    expect(finalizingHtml).toContain('account_info:account_cancellation_team_finalizing_desc');

    const unknownHtml = renderToStaticMarkup(
      React.createElement(MemberPendingPanel, {
        teamName: 'Team A',
        status: UNKNOWN_ENUM_VALUE,
        scheduledCancelAt: '2026-09-01T00:00:00.000Z'
      })
    );
    expect(unknownHtml).toContain('common:UnKnow');
    expect(unknownHtml).not.toContain('account_info:account_cancellation_team_finalizing_desc');
    expect(unknownHtml).not.toContain('account_info:account_cancellation_team_scheduled_at');
    expect(unknownHtml).toContain('data-testid="team-selector"');
  });
});
