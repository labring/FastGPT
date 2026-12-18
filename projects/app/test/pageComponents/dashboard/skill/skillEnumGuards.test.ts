import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';

const mocks = vi.hoisted(() => ({
  router: {
    query: {} as Record<string, unknown>,
    push: vi.fn(),
    replace: vi.fn()
  },
  skillSelectList: [] as any[],
  getBoxProps: vi.fn((arg: { dataId: string; isFolder?: boolean }) => ({
    'data-drag-id': arg.dataId
  })),
  onDropCallback: undefined as ((dragId: string, targetId: string) => void) | undefined,
  openConfirmAction: vi.fn(),
  openConfirm: vi.fn(),
  getSkillDetail: vi.fn(),
  streamInitSkillRuntime: vi.fn()
}));

vi.mock('next/router', () => ({ useRouter: () => mocks.router }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: () => null
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({
    openConfirm: (...args: unknown[]) => {
      mocks.openConfirm(...args);
      return mocks.openConfirmAction;
    },
    ConfirmModal: () => null
  })
}));
vi.mock('@fastgpt/web/hooks/useRequest', async () => {
  const React = await import('react');
  return {
    useRequest: (fn: () => Promise<any>, options?: { manual?: boolean }) => {
      const [data, setData] = React.useState<any>(undefined);
      const [loading, setLoading] = React.useState(!options?.manual);
      const fnRef = React.useRef(fn);
      fnRef.current = fn;
      const run = React.useCallback(() => {
        setLoading(true);
        return Promise.resolve(fnRef.current()).then((res) => {
          setData(res);
          setLoading(false);
          return res;
        });
      }, []);
      React.useEffect(() => {
        if (options?.manual === false) {
          void run();
        }
      }, [options?.manual, run]);
      return { data, loading, run, runAsync: run };
    }
  };
});
vi.mock('@fastgpt/web/hooks/useVirtualGridList', () => ({
  useVirtualGridList: ({ list }: { list: unknown[] }) => ({
    gridRef: { current: null },
    renderVirtualGridItems: (renderItem: (item: any) => React.ReactNode) =>
      list.map((item) => renderItem(item))
  })
}));
vi.mock('@/components/common/folder/useFolderDrag', () => ({
  useFolderDrag: ({ onDrop }: { onDrop: (dragId: string, targetId: string) => void }) => {
    mocks.onDropCallback = onDrop;
    return { getBoxProps: mocks.getBoxProps };
  }
}));
vi.mock('@/components/core/skill/useSkillSandboxOperationGuard', () => ({
  useSkillSandboxOperationGuard: () => ({
    guardSkillSandboxOperation: () => true,
    SkillSandboxOperationGuardModal: null
  })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: { team: { permission: { hasSkillCreatePer: true } } } })
}));
vi.mock(
  '@/pageComponents/app/detail/Edit/FormComponent/ToolSelector/hooks/useSkillSelectData',
  () => ({
    useSkillSelectData: () => ({
      skillList: mocks.skillSelectList,
      isLoadingSkillList: false,
      searchKey: '',
      setSearchKey: vi.fn(),
      paths: [],
      parentId: null,
      refreshSkillList: vi.fn(),
      ScrollData: ({ children }: { children?: React.ReactNode }) =>
        React.createElement('div', null, children),
      onEnterFolder: vi.fn(),
      onUpdateParentId: vi.fn()
    })
  })
);
vi.mock('@/web/core/skill/api', () => ({
  getSkillDetail: mocks.getSkillDetail,
  streamInitSkillRuntime: mocks.streamInitSkillRuntime,
  batchMoveSkills: vi.fn(),
  deleteSkill: vi.fn(),
  postUpdateSkill: vi.fn(),
  postCopySkill: vi.fn(),
  resumeInheritPer: vi.fn(),
  postChangeSkillOwner: vi.fn()
}));
vi.mock('@/web/core/skill/collaborator', () => ({
  getSkillCollaboratorList: vi.fn(),
  postUpdateSkillCollaborators: vi.fn()
}));
vi.mock('@/pageComponents/dashboard/skill/context', async () => {
  const { createContext } = await import('use-context-selector');
  return { SkillListContext: createContext({}) };
});
vi.mock('@/pageComponents/dashboard/skill/detail/useSkillDebugChatStore', () => ({
  useSkillDebugChatStore: (selector: (state: any) => any) =>
    selector({
      skillId: '',
      chatId: 'chat-1',
      setSkillId: vi.fn(),
      setChatId: vi.fn()
    })
}));
vi.mock('@/pageComponents/chat/SandboxEditor/Editor', () => ({
  default: ({ isPreparing }: { isPreparing?: boolean }) =>
    React.createElement('div', {
      'data-testid': 'sandbox-editor',
      'data-preparing': String(Boolean(isPreparing))
    })
}));
vi.mock('@/pageComponents/dashboard/skill/detail/Header', () => ({
  RightHeader: () => null
}));
vi.mock('@/components/common/folder/Path', () => ({ default: () => null }));
vi.mock('@/components/support/permission/IconText', () => ({ default: () => null }));
vi.mock('@/pageComponents/dashboard/ReferencedAppsPopover', () => ({ default: () => null }));
vi.mock('@/pageComponents/dashboard/ListCreateCard', () => ({ default: () => null }));
vi.mock('@/pageComponents/dashboard/skill/SkillDashboardEmptyHero', () => ({
  default: () => null
}));
vi.mock('@/pageComponents/dashboard/ResourceListCard', async () => {
  const React = await import('react');
  return {
    default: ({
      children,
      dragProps
    }: {
      children?: React.ReactNode;
      dragProps?: Record<string, unknown>;
    }) =>
      React.createElement(
        'div',
        { 'data-testid': 'resource-list-card', 'data-draggable': String(Boolean(dragProps)) },
        children
      )
  };
});
vi.mock('@fastgpt/web/components/v2/common/MyModal', async () => {
  const React = await import('react');
  return {
    default: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', { 'data-testid': 'modal' }, children)
  };
});
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyBox', async () => {
  const React = await import('react');
  return {
    default: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children)
  };
});
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) => children
}));
vi.mock('@fastgpt/web/components/common/Input/SearchInput', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/UserBox', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyMenu', () => ({ default: () => null }));
vi.mock('@chakra-ui/react', async (importOriginal) => {
  const React = await import('react');
  const original = await importOriginal<typeof import('@chakra-ui/react')>();
  const Div = React.forwardRef<HTMLDivElement, any>(function Div({ children, ...rest }, ref) {
    return React.createElement(
      'div',
      { ref, 'data-testid': rest['data-testid'], 'data-virtual-item': rest['data-virtual-item'] },
      children
    );
  });
  const Button = ({ children, onClick, isDisabled, 'aria-label': ariaLabel }: any) =>
    React.createElement(
      'button',
      { onClick, disabled: isDisabled, 'aria-label': ariaLabel },
      children
    );
  return {
    ...original,
    Box: Div,
    Flex: Div,
    Grid: Div,
    HStack: Div,
    Button,
    IconButton: Button,
    Checkbox: () => null
  };
});

import SkillSelectModal from '@/pageComponents/app/detail/Edit/FormComponent/ToolSelector/SkillSelectModal';
import SkillList from '@/pageComponents/dashboard/skill/List';
import { SkillListContext } from '@/pageComponents/dashboard/skill/context';
import SkillDetailContextProvider from '@/pageComponents/dashboard/skill/detail/context';
import SkillDetailContent from '@/pageComponents/dashboard/skill/detail/Content';

describe('Skill frontend unknown-enum guards', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.router.query = {};
    mocks.skillSelectList = [];
    mocks.onDropCallback = undefined;
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as any).window = dom.window;
    (globalThis as any).document = dom.window.document;
    container = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    dom.window.close();
  });

  it('hides Add for unknown-source/type skills in SkillSelectModal while allowing Remove for already-selected unknown items', async () => {
    mocks.skillSelectList = [
      {
        _id: 'normal-1',
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        name: 'Normal Skill',
        description: ''
      },
      {
        _id: 'unknown-source-unselected',
        source: UNKNOWN_ENUM_VALUE,
        type: AgentSkillTypeEnum.skill,
        name: 'Future Source Skill',
        description: ''
      },
      {
        _id: 'unknown-type-unselected',
        source: AgentSkillSourceEnum.personal,
        type: UNKNOWN_ENUM_VALUE,
        name: 'Future Type Skill',
        description: ''
      },
      {
        _id: 'unknown-source-selected',
        source: UNKNOWN_ENUM_VALUE,
        type: AgentSkillTypeEnum.skill,
        name: 'Selected Future Source Skill',
        description: ''
      }
    ];
    const onAddSkill = vi.fn();
    const onRemoveSkill = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(SkillSelectModal, {
          selectedSkills: [
            {
              skillId: 'unknown-source-selected',
              source: UNKNOWN_ENUM_VALUE,
              name: 'Selected Future Source Skill',
              description: ''
            }
          ],
          onAddSkill,
          onRemoveSkill,
          onClose: vi.fn()
        })
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const addButtons = buttons.filter((btn) => btn.textContent?.includes('common:Add'));
    const removeButtons = buttons.filter(
      (btn) => btn.getAttribute('aria-label') === 'common:Remove'
    );

    // 仅有正常个人技能显示添加按钮；未知来源与未知类型不显示添加按钮
    expect(addButtons).toHaveLength(1);
    expect(removeButtons).toHaveLength(1);

    await act(async () => {
      addButtons[0].click();
      removeButtons[0].click();
    });
    expect(onAddSkill).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ skillId: 'normal-1', source: AgentSkillSourceEnum.personal })
    );
    expect(onRemoveSkill).toHaveBeenCalledExactlyOnceWith('unknown-source-selected');
  });

  it('disables dragProps and drop move confirmation for unknown-source and unknown-type cards in dashboard Skill List', async () => {
    const skills = [
      {
        _id: 'folder-1',
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.folder,
        name: 'Folder 1',
        description: '',
        category: [],
        createTime: new Date('2026-01-01'),
        updateTime: new Date('2026-01-01'),
        permission: { hasManagePer: true, hasWritePer: true, isOwner: true }
      },
      {
        _id: 'skill-normal',
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        name: 'Normal Skill',
        description: '',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.ready,
        currentVersionId: 'ver-1',
        createTime: new Date('2026-01-01'),
        updateTime: new Date('2026-01-01'),
        permission: { hasManagePer: true, hasWritePer: true, isOwner: true }
      },
      {
        _id: 'skill-unknown-source',
        source: UNKNOWN_ENUM_VALUE,
        type: AgentSkillTypeEnum.skill,
        name: 'Unknown Source Skill',
        description: '',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.ready,
        currentVersionId: 'ver-2',
        createTime: new Date('2026-01-01'),
        updateTime: new Date('2026-01-01'),
        permission: { hasManagePer: true, hasWritePer: true, isOwner: true }
      },
      {
        _id: 'skill-unknown-type',
        source: AgentSkillSourceEnum.personal,
        type: UNKNOWN_ENUM_VALUE,
        name: 'Unknown Type Skill',
        description: '',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.ready,
        currentVersionId: 'ver-3',
        createTime: new Date('2026-01-01'),
        updateTime: new Date('2026-01-01'),
        permission: { hasManagePer: false, hasWritePer: false, isOwner: false }
      }
    ];

    const Provider = SkillListContext.Provider as React.ComponentType<{
      value: any;
      children?: React.ReactNode;
    }>;

    await act(async () => {
      root.render(
        React.createElement(
          Provider,
          {
            value: {
              skills,
              isFetchingSkills: false,
              isEmpty: false,
              refreshSkills: vi.fn(),
              ScrollData: ({ children }: { children?: React.ReactNode }) =>
                React.createElement('div', null, children),
              searchKey: '',
              setSearchKey: vi.fn(),
              parentId: null,
              paths: [],
              folderDetail: undefined,
              listFilters: {
                sort: 'updateTimeDesc',
                creator: { mode: 'all', tmbIds: [] }
              },
              columnCount: 4,
              pageSize: 20,
              isBatchMode: false,
              selectedSkillIds: [],
              onToggleSelectSkill: vi.fn(),
              getSkillFolderList: vi.fn()
            }
          },
          React.createElement(SkillList, {
            guardSkillSandboxOperation: () => true
          })
        )
      );
    });

    // 仅正常个人目录和正常个人技能启用拖拽；未知来源/未知类型无 dragProps
    expect(Array.from(new Set(mocks.getBoxProps.mock.calls.map(([arg]) => arg.dataId)))).toEqual([
      'folder-1',
      'skill-normal'
    ]);

    const cards = Array.from(container.querySelectorAll('[data-testid="resource-list-card"]'));
    expect(cards.map((card) => card.getAttribute('data-draggable'))).toEqual([
      'true',
      'true',
      'false',
      'false'
    ]);

    // 即使手动触发 onDrop，未知来源或未知类型也不会弹出移动确认
    mocks.onDropCallback?.('skill-unknown-source', 'folder-1');
    mocks.onDropCallback?.('skill-unknown-type', 'folder-1');
    expect(mocks.openConfirmAction).not.toHaveBeenCalled();

    mocks.onDropCallback?.('skill-normal', 'folder-1');
    expect(mocks.openConfirmAction).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: 'unknown type',
      overrides: {
        source: AgentSkillSourceEnum.personal,
        type: UNKNOWN_ENUM_VALUE,
        creationStatus: AgentSkillCreationStatusEnum.ready
      }
    },
    {
      label: 'unknown creationStatus',
      overrides: {
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: UNKNOWN_ENUM_VALUE
      }
    },
    {
      label: 'unknown source',
      overrides: {
        source: UNKNOWN_ENUM_VALUE,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.ready
      }
    }
  ])(
    'renders terminal unsupported error state without starting sandbox on detail page for $label',
    async ({ overrides }) => {
      const skillId = '65f000000000000000000099';
      mocks.router.query = { skillId };
      mocks.getSkillDetail.mockResolvedValueOnce({
        _id: skillId,
        name: 'Future Skill',
        description: '',
        category: [],
        currentVersionId: 'ver-1',
        createTime: '2026-01-01T00:00:00.000Z',
        updateTime: '2026-01-01T00:00:00.000Z',
        ...overrides
      });

      await act(async () => {
        root.render(
          React.createElement(
            SkillDetailContextProvider,
            null,
            React.createElement(SkillDetailContent)
          )
        );
      });

      expect(mocks.streamInitSkillRuntime).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="sandbox-editor"]')).toBeNull();
      expect(container.textContent).toContain('skill:sandbox_error_title');
      expect(container.textContent).toContain('skill:unsupported_skill_tip');
      expect(container.textContent).not.toContain('skill:sandbox_retry');
    }
  );

  it('starts sandbox normally on detail page for a recognized ready skill', async () => {
    const skillId = '65f000000000000000000100';
    mocks.router.query = { skillId };
    mocks.getSkillDetail.mockResolvedValueOnce({
      _id: skillId,
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      creationStatus: AgentSkillCreationStatusEnum.ready,
      name: 'Ready Skill',
      description: '',
      category: [],
      currentVersionId: 'ver-1',
      createTime: '2026-01-01T00:00:00.000Z',
      updateTime: '2026-01-01T00:00:00.000Z'
    });
    mocks.streamInitSkillRuntime.mockResolvedValueOnce(undefined);

    await act(async () => {
      root.render(
        React.createElement(
          SkillDetailContextProvider,
          null,
          React.createElement(SkillDetailContent)
        )
      );
    });

    expect(mocks.streamInitSkillRuntime).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="sandbox-editor"]')).not.toBeNull();
    expect(container.textContent).not.toContain('skill:unsupported_skill_tip');
  });
});
