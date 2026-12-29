import { describe, expect, it } from 'vitest';
import {
  getAgentToolSource,
  getSystemToolSecretToolId,
  getTeamPluginSource,
  getToolIdentityKey,
  getToolNameCandidates,
  getToolRawId,
  getToolSetChildDescription,
  hasDebugToolInSelectedTools,
  isTeamPluginSource,
  mergeToolSetChildDescriptions,
  parseDebugToolSource,
  parseTeamPluginSource,
  parseToolsetToolId,
  shouldUseLegacyToolDescriptionFallback,
  splitCombineToolId,
  splitToolsetToolPluginId
} from '@fastgpt/global/core/app/tool/utils';
import { hasDebugToolInNodes } from '@fastgpt/global/core/app/utils';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';

describe('tool set child descriptions', () => {
  it('uses definitions for falsy values except an explicitly empty description', () => {
    expect(getToolSetChildDescription(undefined, 'Definition description')).toBe(
      'Definition description'
    );
    expect(getToolSetChildDescription(null, 'Definition description')).toBe(
      'Definition description'
    );
    expect(getToolSetChildDescription(false, 'Definition description')).toBe(
      'Definition description'
    );
    expect(getToolSetChildDescription(0, 'Definition description')).toBe('Definition description');
    expect(getToolSetChildDescription('', 'Definition description')).toBe('');
    expect(getToolSetChildDescription('  ', 'Definition description')).toBe('  ');
    expect(getToolSetChildDescription(' Custom description ', 'Definition description')).toBe(
      ' Custom description '
    );
  });

  it('preserves saved system descriptions by tool id and external descriptions by name', () => {
    const savedToolConfig = {
      systemToolSet: {
        toolId: 'system-tool-set',
        toolList: [
          { toolId: 'search', name: 'Old search', description: 'Custom system description' },
          { toolId: 'removed', name: 'Removed', description: 'Removed description' }
        ]
      },
      mcpToolSet: {
        url: 'https://example.com/mcp',
        toolList: [
          { name: 'search', description: 'Custom MCP description' },
          { name: 'blank', description: '  ' }
        ]
      },
      httpToolSet: {
        toolList: [
          { name: 'search', description: 'Custom HTTP description' },
          { name: 'blank', description: '' }
        ]
      }
    } as any;
    const templateToolConfig = {
      systemToolSet: {
        toolId: 'system-tool-set',
        toolList: [
          { toolId: 'search', name: 'New search', description: 'System default' },
          { toolId: 'new', name: 'New', description: 'New system default' }
        ]
      },
      mcpToolSet: {
        url: 'https://example.com/mcp',
        toolList: [
          { name: 'search', description: 'MCP default' },
          { name: 'blank', description: 'Blank MCP default' },
          { name: 'new', description: 'New MCP default' }
        ]
      },
      httpToolSet: {
        toolList: [
          { name: 'search', description: 'HTTP default' },
          { name: 'blank', description: 'Blank HTTP default' },
          { name: 'new', description: 'New HTTP default' }
        ]
      }
    } as any;

    expect(mergeToolSetChildDescriptions({ savedToolConfig, templateToolConfig })).toMatchObject({
      systemToolSet: {
        toolList: [
          { toolId: 'search', description: 'Custom system description' },
          { toolId: 'new', description: 'New system default' }
        ]
      },
      mcpToolSet: {
        toolList: [
          { name: 'search', description: 'Custom MCP description' },
          { name: 'blank', description: '  ' },
          { name: 'new', description: 'New MCP default' }
        ]
      },
      httpToolSet: {
        toolList: [
          { name: 'search', description: 'Custom HTTP description' },
          { name: 'blank', description: '' },
          { name: 'new', description: 'New HTTP default' }
        ]
      }
    });
  });

  it('derives system child name preservation from saved and template metadata locales', () => {
    const savedToolConfig = {
      systemToolSet: {
        toolId: 'systemTool-metaso',
        toolList: [
          { toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义描述' },
          { toolId: 'emptyName', name: '', description: '空名保留描述' }
        ]
      }
    };
    const enTemplateToolConfig = {
      systemToolSet: {
        toolId: 'systemTool-metaso',
        toolList: [
          { toolId: 'metasoSearch', name: 'Metaso Search', description: 'Default description' },
          { toolId: 'emptyName', name: 'Fallback Name', description: 'Default empty description' },
          { toolId: 'newChild', name: 'New Child', description: 'New default description' }
        ]
      }
    };

    for (const templateMetadataLocale of ['en', undefined] as const) {
      expect(
        mergeToolSetChildDescriptions({
          savedToolConfig,
          templateToolConfig: enTemplateToolConfig,
          templateMetadataLocale
        })
      ).toMatchObject({
        systemToolSet: {
          toolList: [
            { toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义描述' },
            { toolId: 'emptyName', name: 'Fallback Name', description: '空名保留描述' },
            { toolId: 'newChild', name: 'New Child', description: 'New default description' }
          ]
        }
      });
    }

    expect(
      mergeToolSetChildDescriptions({
        savedToolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [{ toolId: 'metasoSearch', name: 'Metaso Search', description: '自定义描述' }]
          }
        },
        templateToolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [{ toolId: 'metasoSearch', name: '秘塔搜索', description: '中文默认描述' }]
          }
        },
        templateMetadataLocale: 'zh-CN'
      })
    ).toMatchObject({
      systemToolSet: {
        toolList: [{ toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义描述' }]
      }
    });

    expect(
      mergeToolSetChildDescriptions({
        savedToolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [{ toolId: 'metasoSearch', name: 'Old EN Name', description: 'Pinned desc' }]
          }
        },
        templateToolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [
              { toolId: 'metasoSearch', name: 'Metaso Search v2', description: 'New desc' }
            ]
          }
        },
        savedMetadataLocale: 'en',
        templateMetadataLocale: 'en'
      })
    ).toMatchObject({
      systemToolSet: {
        toolList: [{ toolId: 'metasoSearch', name: 'Metaso Search v2', description: 'Pinned desc' }]
      }
    });
  });

  it('matches legacy full and relative system child IDs including internal slashes', () => {
    expect(
      mergeToolSetChildDescriptions({
        savedToolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [
              {
                toolId: 'systemTool-metaso/metasoSearch',
                name: '秘塔搜索',
                description: '自定义描述'
              },
              {
                toolId: 'systemTool-metaso/catalog/search',
                name: '目录搜索',
                description: '斜线子工具描述'
              }
            ]
          }
        },
        templateToolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [
              { toolId: 'metasoSearch', name: 'Metaso Search', description: 'Default description' },
              { toolId: 'catalog/search', name: 'Catalog Search', description: 'Default catalog' }
            ]
          }
        },
        templateMetadataLocale: 'en'
      })
    ).toMatchObject({
      systemToolSet: {
        toolList: [
          { toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义描述' },
          { toolId: 'catalog/search', name: '目录搜索', description: '斜线子工具描述' }
        ]
      }
    });

    expect(
      mergeToolSetChildDescriptions({
        savedToolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [
              { toolId: 'metasoSearch', name: '秘塔搜索', description: '自定义描述' },
              { toolId: 'catalog/search', name: '目录搜索', description: '斜线子工具描述' }
            ]
          }
        },
        templateToolConfig: {
          systemToolSet: {
            toolId: 'systemTool-metaso',
            toolList: [
              {
                toolId: 'systemTool-metaso/metasoSearch',
                name: 'Metaso Search',
                description: 'Default description'
              },
              {
                toolId: 'systemTool-metaso/catalog/search',
                name: 'Catalog Search',
                description: 'Default catalog'
              }
            ]
          }
        },
        templateMetadataLocale: 'en'
      })
    ).toMatchObject({
      systemToolSet: {
        toolList: [
          {
            toolId: 'systemTool-metaso/metasoSearch',
            name: '秘塔搜索',
            description: '自定义描述'
          },
          {
            toolId: 'systemTool-metaso/catalog/search',
            name: '目录搜索',
            description: '斜线子工具描述'
          }
        ]
      }
    });
  });
});

describe('shouldUseLegacyToolDescriptionFallback', () => {
  it('only enables fallback for workflow, system and commercial tools', () => {
    expect(
      shouldUseLegacyToolDescriptionFallback({
        toolId: 'personal-tool',
        flowNodeType: FlowNodeTypeEnum.pluginModule
      })
    ).toBe(true);
    expect(shouldUseLegacyToolDescriptionFallback({ toolId: 'systemTool-search' })).toBe(true);
    expect(shouldUseLegacyToolDescriptionFallback({ toolId: 'commercial-search' })).toBe(true);
    expect(shouldUseLegacyToolDescriptionFallback({ toolId: 'mcp-app/search' })).toBe(false);
    expect(shouldUseLegacyToolDescriptionFallback({ toolId: 'http-app/search' })).toBe(false);
  });
});

describe('splitCombineToolId', () => {
  describe('personal tools (pure ObjectId)', () => {
    it('should parse pure ObjectId as personal tool', () => {
      const result = splitCombineToolId('507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.personal);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
    });

    it('should handle short ObjectId', () => {
      const result = splitCombineToolId('abc123');

      expect(result.source).toBe(AppToolSourceEnum.personal);
      expect(result.pluginId).toBe('abc123');
    });
  });

  describe('personal tools with prefix', () => {
    it('should parse personal-xxx format correctly', () => {
      const result = splitCombineToolId('personal-507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.personal);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
    });
  });

  describe('commercial tools', () => {
    it('should parse commercial-xxx format correctly', () => {
      const result = splitCombineToolId('commercial-507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.commercial);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
    });

    it('should convert commercial-dalle3 to systemTool(Adapt)', () => {
      const result = splitCombineToolId('commercial-dalle3');

      expect(result.source).toBe(AppToolSourceEnum.systemTool);
      expect(result.pluginId).toBe('dalle3');
    });
  });

  describe('systemTool tools', () => {
    it('should parse systemTool-xxx format correctly', () => {
      const result = splitCombineToolId('systemTool-websearch');

      expect(result.source).toBe(AppToolSourceEnum.systemTool);
      expect(result.pluginId).toBe('websearch');
    });

    it('should handle systemTool with complex id', () => {
      const result = splitCombineToolId('systemTool-code-interpreter');

      expect(result.source).toBe(AppToolSourceEnum.systemTool);
      expect(result.pluginId).toBe('code-interpreter');
    });
  });

  describe('mcp tools', () => {
    it('should parse mcp-appId format correctly', () => {
      const result = splitCombineToolId('mcp-507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.mcp);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
      expect(result.authAppId).toBe('507f1f77bcf86cd799439011');
    });

    it('should parse mcp-appId/toolName format correctly', () => {
      const result = splitCombineToolId('mcp-507f1f77bcf86cd799439011/searchTool');

      expect(result.source).toBe(AppToolSourceEnum.mcp);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011/searchTool');
      expect(result.authAppId).toBe('507f1f77bcf86cd799439011');
    });
  });

  describe('http tools', () => {
    it('should parse http-parentId format correctly', () => {
      const result = splitCombineToolId('http-507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.http);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
      expect(result.authAppId).toBe('507f1f77bcf86cd799439011');
    });

    it('should parse http-parentId/toolName format correctly', () => {
      const result = splitCombineToolId('http-507f1f77bcf86cd799439011/apiTool');

      expect(result.source).toBe(AppToolSourceEnum.http);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011/apiTool');
    });
  });

  describe('deprecated community tools', () => {
    it('should convert community-xxx to systemTool', () => {
      const result = splitCombineToolId('community-oldPlugin');

      expect(result.source).toBe(AppToolSourceEnum.systemTool);
      expect(result.pluginId).toBe('oldPlugin');
    });
  });

  describe('error handling', () => {
    it('should throw error when pluginId is empty after split', () => {
      expect(() => splitCombineToolId('commercial-')).toThrow('toolId not found');
    });
  });
});

describe('parseDebugToolSource', () => {
  it('should parse stable tmb debug source', () => {
    expect(parseDebugToolSource('debug:tmbId:tmb-1')).toEqual({
      tmbId: 'tmb-1'
    });
  });

  it('should ignore invalid debug source', () => {
    expect(parseDebugToolSource('debug:invalid')).toBeUndefined();
    expect(parseDebugToolSource('debug:tmbId:tmb-1:session:dbg-1')).toBeUndefined();
    expect(parseDebugToolSource('system')).toBeUndefined();
  });

  it('does not parse debug source from combined tool id', () => {
    expect(() => splitCombineToolId('debug:tmbId:tmb-1|weather')).toThrow('Invalid tool id');
  });
});

describe('team plugin source', () => {
  it('builds and parses a stable team source', () => {
    const source = getTeamPluginSource('team-1');

    expect(source).toBe('teamId:team-1');
    expect(isTeamPluginSource(source)).toBe(true);
    expect(parseTeamPluginSource(source)).toEqual({ teamId: 'team-1' });
  });

  it('rejects malformed team sources', () => {
    expect(parseTeamPluginSource('team')).toBeUndefined();
    expect(parseTeamPluginSource('teamId:team-1:extra')).toBeUndefined();
    expect(parseTeamPluginSource('system')).toBeUndefined();
  });
});

describe('getToolIdentityKey', () => {
  it('keeps system and team tools with the same id distinct', () => {
    const id = 'systemTool-weather';
    const systemKey = getToolIdentityKey(id, 'system');
    const teamKey = getToolIdentityKey(id, 'teamId:team-1');

    expect(systemKey).not.toBe(teamKey);
  });

  it('treats missing source as system source', () => {
    expect(getToolIdentityKey('systemTool-weather', undefined)).toBe(
      getToolIdentityKey('systemTool-weather', 'system')
    );
  });
});

describe('debug tool detection', () => {
  const source = 'debug:tmbId:tmb-1';
  const toolId = 'systemTool-weather';

  it.each([
    { name: 'explicit debug', tool: { source }, expected: true },
    {
      name: 'nested system tool',
      tool: { toolConfig: { systemTool: { toolId, source } } },
      expected: true
    },
    {
      name: 'nested toolset',
      tool: { toolConfig: { systemToolSet: { toolId, source, toolList: [] } } },
      expected: true
    },
    {
      name: 'explicit source wins',
      tool: { source: 'system', toolConfig: { systemTool: { toolId, source } } },
      expected: false
    },
    { name: 'debug-looking ID', tool: { pluginId: source + '|weather' }, expected: false }
  ])('checks selected tools at publish for $name', ({ tool, expected }) => {
    const selectedTools = [
      {
        id: toolId,
        name: 'Weather',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        outputs: [],
        ...tool
      }
    ];
    expect(hasDebugToolInSelectedTools(selectedTools)).toBe(expected);
    expect(
      hasDebugToolInNodes([
        {
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [{ key: NodeInputKeyEnum.selectedTools, value: selectedTools }]
        }
      ] as any)
    ).toBe(expected);
  });

  it('detects explicit debug source in workflow nodes', () => {
    expect(
      hasDebugToolInNodes([
        {
          pluginId: 'systemTool-weather',
          source: 'debug:tmbId:tmb-1',
          inputs: []
        } as any
      ])
    ).toBe(true);
  });

  it('detects debug tool references in Agent aiSystemPrompt for both V2 and legacy formats', () => {
    expect(
      hasDebugToolInNodes([
        {
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.aiSystemPrompt,
              value: '调试请用 {{@plugin:debug:tmb1:local_calc@}}'
            }
          ]
        }
      ] as any)
    ).toBe(true);

    expect(
      hasDebugToolInNodes([
        {
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.aiSystemPrompt,
              value: '调试请用 {{@debug:tmbId:tmb1:systemTool-local_calc@}}'
            }
          ]
        }
      ] as any)
    ).toBe(true);

    expect(
      hasDebugToolInNodes([
        {
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.aiSystemPrompt,
              value: '正式请用 {{@plugin:system:metaso@}}'
            }
          ]
        }
      ] as any)
    ).toBe(false);
  });
});

describe('getToolRawId', () => {
  it('should return pluginId for pure ObjectId', () => {
    const result = getToolRawId('507f1f77bcf86cd799439011');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should return pluginId for commercial tool', () => {
    const result = getToolRawId('commercial-507f1f77bcf86cd799439011');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should return parentId for mcp tool with toolName', () => {
    const result = getToolRawId('mcp-507f1f77bcf86cd799439011/searchTool');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should return parentId for http tool with toolName', () => {
    const result = getToolRawId('http-507f1f77bcf86cd799439011/apiTool');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should handle systemTool correctly', () => {
    const result = getToolRawId('systemTool-websearch');
    expect(result).toBe('websearch');
  });

  it('should handle personal tool with prefix', () => {
    const result = getToolRawId('personal-507f1f77bcf86cd799439011');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should handle converted community tool', () => {
    const result = getToolRawId('community-oldPlugin');
    expect(result).toBe('oldPlugin');
  });
});

describe('splitToolsetToolPluginId', () => {
  it('should preserve slashes inside tool name', () => {
    const result = splitToolsetToolPluginId('toolset-abc/namespace/nestedTool');

    expect(result).toEqual({
      parentId: 'toolset-abc',
      toolName: 'namespace/nestedTool'
    });
  });

  it('should preserve leading slash in tool name', () => {
    const result = splitToolsetToolPluginId('69e20f48dbec7c6ece77556b//test');

    expect(result).toEqual({
      parentId: '69e20f48dbec7c6ece77556b',
      toolName: '/test'
    });
  });
});

describe('parseToolsetToolId', () => {
  it('should parse combined HTTP tool id and preserve leading slash in tool name', () => {
    const result = parseToolsetToolId('http-69e20f48dbec7c6ece77556b//test');

    expect(result).toEqual({
      parentId: '69e20f48dbec7c6ece77556b',
      toolName: '/test'
    });
  });
});

describe('getToolNameCandidates', () => {
  it('should prefer full tool name and fallback to last segment for legacy ids', () => {
    expect(getToolNameCandidates('toolset/tool')).toEqual(['toolset/tool', 'tool']);
  });

  it('should preserve leading slash name before fallback', () => {
    expect(getToolNameCandidates('/test')).toEqual(['/test', 'test']);
  });
});

describe('getSystemToolSecretToolId and getAgentToolSource', () => {
  it('resolves toolId from toolConfig before falling back to pluginId or id', () => {
    expect(
      getSystemToolSecretToolId({
        pluginId: 'fallback-plugin',
        id: 'fallback-id',
        toolConfig: {
          systemTool: { toolId: 'systemTool-dalle3', source: 'teamId:t1' }
        }
      })
    ).toBe('systemTool-dalle3');

    expect(
      getSystemToolSecretToolId({
        id: 'fallback-id',
        toolConfig: {
          systemToolSet: { toolId: 'systemTool-github', source: 'system' }
        }
      })
    ).toBe('systemTool-github');

    expect(getSystemToolSecretToolId({ pluginId: 'systemTool-search', id: 'node-id' })).toBe(
      'systemTool-search'
    );
    expect(getSystemToolSecretToolId({ id: 'systemTool-legacy' })).toBe('systemTool-legacy');
  });

  it('resolves source from top-level source or toolConfig fallback', () => {
    expect(
      getAgentToolSource({
        source: 'teamId:top',
        toolConfig: { systemTool: { toolId: 'systemTool-a', source: 'teamId:nested' } }
      })
    ).toBe('teamId:top');

    expect(
      getAgentToolSource({
        toolConfig: { systemTool: { toolId: 'systemTool-a', source: 'teamId:nested' } }
      })
    ).toBe('teamId:nested');

    expect(
      getAgentToolSource({
        toolConfig: {
          systemToolSet: { toolId: 'systemTool-set', source: 'teamId:set' }
        }
      })
    ).toBe('teamId:set');
  });
});
