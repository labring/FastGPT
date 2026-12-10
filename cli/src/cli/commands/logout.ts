import type { CliCommandSpec } from '../pipeline';

export function createLogoutCommandSpec(): CliCommandSpec {
  return {
    path: ['logout'],
    aliases: ['auth logout'],
    summary: 'Revoke session (when applicable) and remove stored credentials for a profile',
    risk: 'write',
    authModes: ['none'],
    options: [
      {
        name: 'all',
        flags: '--all',
        takesValue: false,
        description: 'Revoke all sessions across all devices instead of only this CLI session'
      },
      {
        name: 'local',
        flags: '--local',
        takesValue: false,
        description: 'Only clear local credentials without calling /session/logout'
      },
      {
        name: 'purge',
        flags: '--purge',
        takesValue: false,
        description: 'Remove the entire profile entry from config.json'
      }
    ],
    examples: [
      { description: 'Logout current CLI session', args: ['logout'] },
      { description: 'Logout all sessions across all devices', args: ['logout', '--all'] },
      {
        description: 'Remove profile completely',
        args: ['logout', '--profile', 'staging', '--purge']
      }
    ],
    execute: async ({ global, options, container }) =>
      container.authService.logout({
        global,
        local: options.local === true,
        purge: options.purge === true,
        all: options.all === true
      })
  };
}
