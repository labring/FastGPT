import { createExportPaths, exportPaths } from '../../../../download';
import type { OpenAPIPath } from '../../../../type';
import { DevApiTagsMap } from '../../../../tag';
import {
  DeleteTeamMemberQuerySchema,
  ForbidTeamMemberBodySchema,
  GetTeamMemberCountResponseSchema,
  LeaveTeamQuerySchema,
  ListTeamMembersBodySchema,
  ListTeamMembersResponseSchema,
  RestoreTeamMemberBodySchema,
  UpdateTeamMemberInviteBodySchema,
  UpdateTeamMemberNameBodySchema,
  UpdateTeamMemberNameByManagerBodySchema
} from './api';

const TeamMemberTags = [DevApiTagsMap.teamMember];

export const TeamMemberPath: OpenAPIPath = {
  '/proApi/support/user/team/member/count': {
    get: {
      summary: '获取团队成员数量',
      description: '获取当前团队未离开及未停用的成员数量',
      tags: [...TeamMemberTags],
      responses: {
        200: {
          description: '成功返回团队成员数量',
          content: {
            'application/json': {
              schema: GetTeamMemberCountResponseSchema
            }
          }
        }
      }
    }
  },
  '/proApi/support/user/team/member/delete': {
    delete: {
      summary: '删除团队成员',
      description:
        '将指定团队成员移出当前团队或确认待交接成员离开，必须通过 transferTmbId 指定资源与权限接收人',
      tags: [...TeamMemberTags],
      requestParams: {
        query: DeleteTeamMemberQuerySchema
      },
      responses: {
        200: {
          description: '团队成员删除成功（核心资源已同步交接，海量集合文档权限由后台异步收敛）'
        },
        409: {
          description: '成员状态已变化、锁竞争冲突或目标成员存在进行中的离职交接任务'
        }
      }
    }
  },
  '/proApi/support/user/team/member/forbid': {
    post: {
      summary: '停用团队成员',
      description: '在外部成员同步模式下停用指定活跃团队成员，保留其资源、权限与凭证',
      tags: [...TeamMemberTags],
      requestBody: {
        content: {
          'application/json': {
            schema: ForbidTeamMemberBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '团队成员停用成功'
        }
      }
    }
  },
  ...createExportPaths({
    path: exportPaths.member,
    summary: '导出团队成员',
    description: '将当前团队成员信息导出为 XLSX 文件',
    tags: [...TeamMemberTags]
  }),
  '/proApi/support/user/team/member/leave': {
    delete: {
      summary: '离开团队',
      description:
        '当前用户主动离开当前团队，必须通过 transferTmbId 指定资源与权限接收人；团队所有者不能执行此操作',
      tags: [...TeamMemberTags],
      requestParams: {
        query: LeaveTeamQuerySchema
      },
      responses: {
        200: {
          description: '离开团队成功（核心资源已同步交接，海量集合文档权限由后台异步收敛）'
        },
        409: {
          description: '成员状态已变化或当前成员存在进行中的离职交接任务'
        }
      }
    }
  },
  '/proApi/support/user/team/member/list': {
    post: {
      summary: '获取团队成员列表',
      description:
        '分页获取当前团队成员，支持状态、关键词、组织、成员组和指定成员 ID 筛选；默认按状态分组后按成员名首字母/拼音排序（同首字母中文优先于英文，数字和其他字符排在后面），可将当前登录成员置顶',
      tags: [...TeamMemberTags],
      requestBody: {
        content: {
          'application/json': {
            schema: ListTeamMembersBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回团队成员列表',
          content: {
            'application/json': {
              schema: ListTeamMembersResponseSchema
            }
          }
        }
      }
    }
  },
  '/proApi/support/user/team/member/restore': {
    post: {
      summary: '恢复团队成员',
      description: '将指定团队成员状态恢复为 active',
      tags: [...TeamMemberTags],
      requestBody: {
        content: {
          'application/json': {
            schema: RestoreTeamMemberBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '团队成员恢复成功'
        }
      }
    }
  },
  '/proApi/support/user/team/member/updateInvite': {
    put: {
      summary: '更新团队成员邀请状态',
      description: '当前用户接受自己的历史待确认团队成员邀请（仅允许 waiting 迁移至 active）',
      tags: [...TeamMemberTags],
      requestBody: {
        content: {
          'application/json': {
            schema: UpdateTeamMemberInviteBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '团队成员邀请状态更新成功'
        },
        409: {
          description: '成员状态不允许通过邀请接口变更或存在进行中的离职交接任务'
        }
      }
    }
  },
  '/proApi/support/user/team/member/updateName': {
    put: {
      summary: '更新当前用户成员名称',
      description: '当前用户更新自己在当前团队中的成员名称',
      tags: [...TeamMemberTags],
      requestBody: {
        content: {
          'application/json': {
            schema: UpdateTeamMemberNameBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成员名称更新成功'
        }
      }
    }
  },
  '/proApi/support/user/team/member/updateNameByManager': {
    put: {
      summary: '管理员更新团队成员名称',
      description: '团队管理员更新指定团队成员的名称',
      tags: [...TeamMemberTags],
      requestBody: {
        content: {
          'application/json': {
            schema: UpdateTeamMemberNameByManagerBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成员名称更新成功'
        }
      }
    }
  }
};
