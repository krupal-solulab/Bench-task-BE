import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
const NO_ROLE_PERMS = {
  canCreateTask: false,
  canEditAnyTask: false,
  canDeleteTask: false,
  canChangeAnyTaskStatus: false,
  canManageSprints: false,
  canManageProject: false,
};
import { Model } from 'mongoose';
import { Role } from 'src/common/enums/role.enum';
import { IssueTypeLevel } from 'src/common/enums/issue-type.enum';
import { IssueTypeDefinitionDto } from 'src/modules/projects/dto/put-issue-types.dto';
import { ProjectStatus } from 'src/common/enums/project-status.enum';
import { StatusCategory } from 'src/common/enums/status-category.enum';
import { AuthenticatedUser } from 'src/common/interfaces/jwt-payload.interface';
import { ProjectsService } from 'src/modules/projects/projects.service';
import { ProjectsRepository } from 'src/modules/projects/projects.repository';
import { ProjectActivityAction } from 'src/modules/projects/schemas/project-activity.schema';
import { DEFAULT_WORKFLOW } from 'src/modules/projects/schemas/workflow.schema';
import { CustomFieldType } from 'src/modules/projects/schemas/custom-field.schema';
import {
  AutomationActionType,
  AutomationConditionField,
  AutomationTriggerType,
} from 'src/modules/projects/schemas/automation-rule.schema';
import {
  NotificationChannel,
  NotificationSchemeEvent,
} from 'src/modules/projects/schemas/notification-scheme.schema';
import { UsersRepository } from 'src/modules/users/users.repository';
import { PermissionSchemesService } from 'src/permission-schemes/permission-schemes.service';
import { SecuritySchemesService } from 'src/security-schemes/security-schemes.service';
import { FieldPermissionSchemesService } from 'src/field-permission-schemes/field-permission-schemes.service';
import { TeamsService } from 'src/modules/teams/teams.service';
import { ProjectRolesService } from 'src/modules/project-roles/project-roles.service';
import { CacheService } from 'src/redis/cache.service';
import { TaskDocument } from 'src/modules/tasks/schemas/task.schema';
import { TaskActivityDocument } from 'src/modules/tasks/schemas/task-activity.schema';
import { CommentDocument } from 'src/modules/comments/schemas/comment.schema';
import { SprintDocument } from 'src/modules/sprints/schemas/sprint.schema';
import { ProjectCategoryDocument } from 'src/modules/project-categories/schemas/project-category.schema';

// Wrapped in `new Types.ObjectId(...)` by ProjectsService.create(), so this must be valid hex.
const ORG_A = '507f1f77bcf86cd799439099';
const PROJECT_ID = '507f1f77bcf86cd799439010';
const ADMIN_ID = '507f1f77bcf86cd799439011';
const MANAGER_ID = '507f1f77bcf86cd799439012';
const DEV_ID = '507f1f77bcf86cd799439013';
const OTHER_DEV_ID = '507f1f77bcf86cd799439014';

function makeProject(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: PROJECT_ID,
    _id: PROJECT_ID,
    name: 'Project A',
    organizationId: { toString: () => ORG_A },
    owner: { toString: () => MANAGER_ID },
    members: [],
    status: ProjectStatus.IN_PROGRESS,
    startDate: new Date('2026-01-01'),
    dueDate: null,
    components: [],
    componentLeads: [],
    customFields: [],
    customFieldOverridesByType: [],
    automationRules: [],
    workflowsByType: [],
    permissionSchemeId: null,
    roleAssignments: [],
    defaultApprovers: null,
    securitySchemeId: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  } as never;
}

function makeUser(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return { id: ADMIN_ID, email: 'a@a.com', role: Role.ADMIN, organizationId: ORG_A, ...overrides };
}

const NO_PERMS = {
  canCreateTask: false,
  canEditAnyTask: false,
  canDeleteTask: false,
  canChangeAnyTaskStatus: false,
  canManageSprints: false,
};

function makeMember(userId: string, permissions: Partial<Record<string, boolean>> | null = null) {
  return {
    user: { toString: () => userId },
    joinedAt: new Date('2026-01-01'),
    permissions: permissions ? { ...NO_PERMS, ...permissions } : null,
  };
}

describe('ProjectsService', () => {
  let projectsRepository: jest.Mocked<
    Pick<
      ProjectsRepository,
      | 'create'
      | 'findByIdActive'
      | 'updateById'
      | 'addMembers'
      | 'removeMember'
      | 'isMember'
      | 'logActivity'
      | 'softDelete'
      | 'keyExistsInOrg'
      | 'incrementIssueSeq'
      | 'setMemberPermissions'
    >
  >;
  let usersRepository: jest.Mocked<Pick<UsersRepository, 'findById' | 'findByIds'>>;
  let cacheService: jest.Mocked<Pick<CacheService, 'delByPattern'>>;
  let permissionSchemesService: jest.Mocked<Pick<PermissionSchemesService, 'findByIdOrNull'>>;
  let securitySchemesService: jest.Mocked<Pick<SecuritySchemesService, 'findByIdOrNull'>>;
  let fieldPermissionSchemesService: jest.Mocked<
    Pick<FieldPermissionSchemesService, 'findByIdOrNull'>
  >;
  let teamsService: jest.Mocked<Pick<TeamsService, 'findTeamIdsForUser' | 'countTeamsInOrg'>>;
  let projectRolesService: jest.Mocked<Pick<ProjectRolesService, 'findByIdOrNull'>>;
  let taskModel: {
    countDocuments: jest.Mock;
    find: jest.Mock;
    updateMany: jest.Mock;
    aggregate: jest.Mock;
    distinct: jest.Mock;
  };
  let commentModel: { updateMany: jest.Mock };
  let sprintModel: { updateMany: jest.Mock };
  let taskActivityModel: { find: jest.Mock; aggregate: jest.Mock };
  let service: ProjectsService;

  beforeEach(() => {
    projectsRepository = {
      create: jest.fn(),
      findByIdActive: jest.fn(),
      updateById: jest.fn(),
      addMembers: jest.fn(),
      removeMember: jest.fn(),
      isMember: jest.fn(),
      logActivity: jest.fn(),
      softDelete: jest.fn(),
      keyExistsInOrg: jest.fn().mockResolvedValue(false),
      incrementIssueSeq: jest.fn(),
      setMemberPermissions: jest.fn().mockResolvedValue(undefined),
    };
    usersRepository = { findById: jest.fn(), findByIds: jest.fn() };
    cacheService = { delByPattern: jest.fn().mockResolvedValue(0) };
    permissionSchemesService = { findByIdOrNull: jest.fn().mockResolvedValue(null) };
    securitySchemesService = { findByIdOrNull: jest.fn().mockResolvedValue(null) };
    fieldPermissionSchemesService = { findByIdOrNull: jest.fn().mockResolvedValue(null) };
    teamsService = {
      findTeamIdsForUser: jest.fn().mockResolvedValue([]),
      countTeamsInOrg: jest.fn().mockResolvedValue(0),
    };
    projectRolesService = { findByIdOrNull: jest.fn().mockResolvedValue(null) };
    taskModel = {
      countDocuments: jest.fn().mockResolvedValue(0),
      find: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue([]) }),
      updateMany: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(undefined) }),
      aggregate: jest.fn(),
      distinct: jest.fn().mockResolvedValue([]),
    };
    commentModel = {
      updateMany: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(undefined) }),
    };
    sprintModel = {
      updateMany: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(undefined) }),
    };
    taskActivityModel = {
      find: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({
          select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        }),
      }),
      aggregate: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue([]) }),
    };

    service = new ProjectsService(
      projectsRepository as unknown as ProjectsRepository,
      usersRepository as unknown as UsersRepository,
      cacheService as unknown as CacheService,
      permissionSchemesService as unknown as PermissionSchemesService,
      securitySchemesService as unknown as SecuritySchemesService,
      fieldPermissionSchemesService as unknown as FieldPermissionSchemesService,
      teamsService as unknown as TeamsService,
      projectRolesService as unknown as ProjectRolesService,
      taskModel as unknown as Model<TaskDocument>,
      taskActivityModel as unknown as Model<TaskActivityDocument>,
      commentModel as unknown as Model<CommentDocument>,
      sprintModel as unknown as Model<SprintDocument>,
      { exists: jest.fn().mockResolvedValue(null) } as unknown as Model<ProjectCategoryDocument>,
      { updateOne: jest.fn() } as never,
      { list: jest.fn().mockResolvedValue([]), findInOrgOrThrow: jest.fn() } as never,
    );
  });

  describe('assertUserCanView / assertUserCanManage / isProjectMember', () => {
    it('allows a same-org Admin to view and manage regardless of membership', () => {
      const project = makeProject();
      expect(() =>
        service.assertUserCanView(project, makeUser({ role: Role.ADMIN })),
      ).not.toThrow();
      expect(() =>
        service.assertUserCanManage(project, makeUser({ role: Role.ADMIN })),
      ).not.toThrow();
    });

    it('denies an Admin from a different organization', () => {
      const project = makeProject();
      const crossOrgAdmin = makeUser({ role: Role.ADMIN, organizationId: 'org-b' });
      expect(() => service.assertUserCanView(project, crossOrgAdmin)).toThrow(ForbiddenException);
    });

    it('allows the owning Manager to manage, but not a non-owning Manager', () => {
      const project = makeProject();
      expect(() =>
        service.assertUserCanManage(project, makeUser({ id: MANAGER_ID, role: Role.MANAGER })),
      ).not.toThrow();
      expect(() =>
        service.assertUserCanManage(project, makeUser({ id: OTHER_DEV_ID, role: Role.MANAGER })),
      ).toThrow(ForbiddenException);
    });

    it('allows a member Developer to view but not manage', () => {
      projectsRepository.isMember.mockReturnValue(true);
      const project = makeProject();
      expect(() =>
        service.assertUserCanView(project, makeUser({ id: DEV_ID, role: Role.DEVELOPER })),
      ).not.toThrow();
      expect(() =>
        service.assertUserCanManage(project, makeUser({ id: DEV_ID, role: Role.DEVELOPER })),
      ).toThrow(ForbiddenException);
    });

    it('denies a non-member Developer from viewing', () => {
      projectsRepository.isMember.mockReturnValue(false);
      const project = makeProject();
      expect(() =>
        service.assertUserCanView(project, makeUser({ id: DEV_ID, role: Role.DEVELOPER })),
      ).toThrow(ForbiddenException);
    });
  });

  describe('create', () => {
    it('rejects a dueDate before the startDate', async () => {
      await expect(
        service.create(
          { name: 'x', startDate: '2026-06-01', dueDate: '2026-05-01' } as never,
          makeUser({ role: Role.MANAGER }),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(projectsRepository.create).not.toHaveBeenCalled();
    });

    it('rejects an invalid owner override (not an Admin/Manager in the same org)', async () => {
      usersRepository.findById.mockResolvedValue({
        id: OTHER_DEV_ID,
        role: Role.DEVELOPER,
        organizationId: { toString: () => ORG_A },
      } as never);

      await expect(
        service.create({ name: 'x', owner: OTHER_DEV_ID } as never, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(BadRequestException);
    });

    it('lets an Admin assign a valid Manager as the project owner', async () => {
      usersRepository.findById.mockResolvedValue({
        id: MANAGER_ID,
        role: Role.MANAGER,
        organizationId: { toString: () => ORG_A },
      } as never);
      projectsRepository.create.mockResolvedValue(makeProject());
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());

      await service.create(
        { name: 'x', owner: MANAGER_ID } as never,
        makeUser({ role: Role.ADMIN }),
      );

      expect(projectsRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ owner: expect.anything() }),
      );
    });

    // Managers may be members (project invites can grant either role) - Admins never are.
    it.each([
      ['an Admin', { role: Role.ADMIN, isActive: true }],
      ['an inactive Developer', { role: Role.DEVELOPER, isActive: false }],
    ])('rejects %s as a member', async (_label, member) => {
      usersRepository.findByIds.mockResolvedValue([{ id: DEV_ID, ...member } as never]);

      await expect(
        service.create(
          { name: 'x', memberIds: [DEV_ID] } as never,
          makeUser({ role: Role.MANAGER, id: MANAGER_ID }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an explicit key already used by another project in the org', async () => {
      projectsRepository.keyExistsInOrg.mockResolvedValue(true);

      await expect(
        service.create(
          { name: 'x', key: 'SUP' } as never,
          makeUser({ role: Role.MANAGER, id: MANAGER_ID }),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(projectsRepository.create).not.toHaveBeenCalled();
    });

    it('accepts an available explicit key', async () => {
      projectsRepository.keyExistsInOrg.mockResolvedValue(false);
      projectsRepository.create.mockResolvedValue(makeProject({ key: 'SUP' }));
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ key: 'SUP' }));

      await service.create(
        { name: 'x', key: 'SUP' } as never,
        makeUser({ role: Role.MANAGER, id: MANAGER_ID }),
      );

      expect(projectsRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'SUP' }),
      );
    });
  });

  describe('update', () => {
    it('rejects a dueDate before the (possibly-existing) startDate', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ startDate: new Date('2026-06-01') }),
      );

      await expect(
        service.update(
          'project-1',
          { dueDate: '2026-01-01' } as never,
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects changing a key that is already set (immutable once assigned)', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ key: 'OLD' }));

      await expect(
        service.update('project-1', { key: 'NEW' } as never, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(ConflictException);
    });

    it('allows setting a key for the first time via update', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ key: null }));
      projectsRepository.keyExistsInOrg.mockResolvedValue(false);
      projectsRepository.updateById.mockResolvedValue(makeProject({ key: 'SUP' }));

      await service.update('project-1', { key: 'SUP' } as never, makeUser({ role: Role.ADMIN }));

      expect(projectsRepository.updateById).toHaveBeenCalledWith(
        'project-1',
        expect.objectContaining({ key: 'SUP' }),
      );
    });
  });

  describe('getOrAssignKey', () => {
    it('returns the existing key without touching the repository', async () => {
      const key = await service.getOrAssignKey(makeProject({ key: 'SUP' }));

      expect(key).toBe('SUP');
      expect(projectsRepository.updateById).not.toHaveBeenCalled();
    });

    it('derives a key from the project name when none is set', async () => {
      projectsRepository.keyExistsInOrg.mockResolvedValue(false);
      projectsRepository.updateById.mockResolvedValue(makeProject());

      const key = await service.getOrAssignKey(makeProject({ key: null, name: 'Support Desk' }));

      expect(key).toBe('SUPP');
      expect(projectsRepository.updateById).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ key: 'SUPP' }),
      );
    });

    it('falls back to "PRJ" when the name has no letters', async () => {
      projectsRepository.keyExistsInOrg.mockResolvedValue(false);
      projectsRepository.updateById.mockResolvedValue(makeProject());

      const key = await service.getOrAssignKey(makeProject({ key: null, name: '2026' }));

      expect(key).toBe('PRJ');
    });

    it('dedupes against an existing key in the org by appending a number', async () => {
      projectsRepository.keyExistsInOrg
        .mockResolvedValueOnce(true) // "SUPP" taken
        .mockResolvedValueOnce(false); // "SUPP2" free

      const key = await service.getOrAssignKey(makeProject({ key: null, name: 'Support Desk' }));

      expect(key).toBe('SUPP2');
    });
  });

  describe('updateStatus', () => {
    it('is a no-op when already at the target status', async () => {
      const project = makeProject({ status: ProjectStatus.IN_PROGRESS });
      projectsRepository.findByIdActive.mockResolvedValue(project);

      const result = await service.updateStatus(
        'project-1',
        ProjectStatus.IN_PROGRESS,
        makeUser({ role: Role.ADMIN }),
      );
      expect(result.id).toBe(PROJECT_ID);
      expect(projectsRepository.updateById).not.toHaveBeenCalled();
    });

    it('rejects an illegal transition (Planning -> Completed)', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ status: ProjectStatus.PLANNING }),
      );

      await expect(
        service.updateStatus('project-1', ProjectStatus.COMPLETED, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(ConflictException);
    });

    it('blocks completing a project with open (non-Done) tasks', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ status: ProjectStatus.IN_PROGRESS }),
      );
      taskModel.countDocuments.mockResolvedValue(2);

      await expect(
        service.updateStatus('project-1', ProjectStatus.COMPLETED, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(ConflictException);
      expect(projectsRepository.updateById).not.toHaveBeenCalled();
    });

    it('allows completing a project once every task is Done, and logs the transition', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ status: ProjectStatus.IN_PROGRESS }),
      );
      taskModel.countDocuments.mockResolvedValue(0);
      projectsRepository.updateById.mockResolvedValue(
        makeProject({ status: ProjectStatus.COMPLETED }),
      );

      await service.updateStatus(
        'project-1',
        ProjectStatus.COMPLETED,
        makeUser({ role: Role.ADMIN }),
      );

      expect(projectsRepository.logActivity).toHaveBeenCalledWith(
        'project-1',
        ADMIN_ID,
        ProjectActivityAction.STATUS_CHANGED,
        ProjectStatus.IN_PROGRESS,
        ProjectStatus.COMPLETED,
      );
    });
  });

  describe('addMembers', () => {
    it('logs one MEMBER_ADDED activity per genuinely-new member', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      usersRepository.findByIds.mockResolvedValue([
        { id: DEV_ID, role: Role.DEVELOPER, isActive: true } as never,
      ]);
      projectsRepository.addMembers.mockResolvedValue([DEV_ID]);

      await service.addMembers('project-1', [DEV_ID], makeUser({ role: Role.ADMIN }));

      expect(projectsRepository.logActivity).toHaveBeenCalledWith(
        'project-1',
        ADMIN_ID,
        ProjectActivityAction.MEMBER_ADDED,
        null,
        DEV_ID,
      );
    });

    it('logs no activity when every requested member is already a member (idempotent)', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      usersRepository.findByIds.mockResolvedValue([
        { id: DEV_ID, role: Role.DEVELOPER, isActive: true } as never,
      ]);
      projectsRepository.addMembers.mockResolvedValue([]);

      await service.addMembers('project-1', [DEV_ID], makeUser({ role: Role.ADMIN }));

      expect(projectsRepository.logActivity).not.toHaveBeenCalled();
    });
  });

  describe('removeMember', () => {
    it('blocks removal when the member has open tasks and no reassignTo is given', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      taskModel.find.mockReturnValue({
        exec: jest.fn().mockResolvedValue([{ _id: 'task-1' }]),
      });

      await expect(
        service.removeMember('project-1', DEV_ID, undefined, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(ConflictException);
      expect(projectsRepository.removeMember).not.toHaveBeenCalled();
    });

    it('rejects a reassignTo target who is not the owner or a member', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      projectsRepository.isMember.mockReturnValue(false);
      taskModel.find.mockReturnValue({
        exec: jest.fn().mockResolvedValue([{ _id: 'task-1' }]),
      });

      await expect(
        service.removeMember('project-1', DEV_ID, OTHER_DEV_ID, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(BadRequestException);
    });

    it('reassigns open tasks and removes the member when reassignTo is valid', async () => {
      const project = makeProject();
      projectsRepository.findByIdActive.mockResolvedValue(project);
      projectsRepository.isMember.mockReturnValue(true);
      taskModel.find.mockReturnValue({
        exec: jest.fn().mockResolvedValue([{ _id: 'task-1' }]),
      });

      await service.removeMember('project-1', DEV_ID, OTHER_DEV_ID, makeUser({ role: Role.ADMIN }));

      expect(taskModel.updateMany).toHaveBeenCalled();
      expect(projectsRepository.removeMember).toHaveBeenCalledWith('project-1', DEV_ID);
      expect(projectsRepository.logActivity).toHaveBeenCalledWith(
        'project-1',
        ADMIN_ID,
        ProjectActivityAction.MEMBER_REMOVED,
        DEV_ID,
        null,
      );
    });

    it('removes a member with no open tasks without requiring reassignTo', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      taskModel.find.mockReturnValue({ exec: jest.fn().mockResolvedValue([]) });

      await service.removeMember('project-1', DEV_ID, undefined, makeUser({ role: Role.ADMIN }));

      expect(projectsRepository.removeMember).toHaveBeenCalledWith('project-1', DEV_ID);
    });
  });

  describe('softDelete', () => {
    it("cascades soft-deletion to the project's tasks and their comments", async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      taskModel.find.mockReturnValue({
        exec: jest.fn().mockResolvedValue([{ _id: 'task-1' }, { _id: 'task-2' }]),
      });

      await service.softDelete('project-1', makeUser({ role: Role.ADMIN }));

      expect(taskModel.updateMany).toHaveBeenCalledWith(
        { _id: { $in: ['task-1', 'task-2'] } },
        expect.objectContaining({ deletedAt: expect.any(Date) }),
      );
      expect(commentModel.updateMany).toHaveBeenCalledWith(
        { task: { $in: ['task-1', 'task-2'] } },
        expect.objectContaining({ deletedAt: expect.any(Date) }),
      );
    });

    it('skips the cascade entirely when the project has no tasks', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      taskModel.find.mockReturnValue({ exec: jest.fn().mockResolvedValue([]) });

      await service.softDelete('project-1', makeUser({ role: Role.ADMIN }));

      expect(taskModel.updateMany).not.toHaveBeenCalled();
      expect(commentModel.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('getWorkflow', () => {
    it('returns the system default when the project has no custom workflow', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ workflow: null }));

      const workflow = await service.getWorkflow('project-1', makeUser({ role: Role.ADMIN }));

      expect(workflow).toEqual(DEFAULT_WORKFLOW);
    });

    it("returns the project's own custom workflow when set", async () => {
      const custom = {
        statuses: [{ name: 'Backlog', category: StatusCategory.TODO }],
        transitions: [],
        initialStatus: 'Backlog',
      };
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ workflow: custom }));

      const workflow = await service.getWorkflow('project-1', makeUser({ role: Role.ADMIN }));

      expect(workflow).toEqual(custom);
    });

    it('with an issueType, returns the project default when that type has no override (regression)', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ workflow: null }));

      const workflow = await service.getWorkflow(
        'project-1',
        makeUser({ role: Role.ADMIN }),
        'Bug',
      );

      expect(workflow).toEqual(DEFAULT_WORKFLOW);
    });

    it("with an issueType, returns that type's own override when configured", async () => {
      const bugWorkflow = {
        statuses: [{ name: 'Triage', category: StatusCategory.TODO }],
        transitions: [],
        initialStatus: 'Triage',
      };
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ workflowsByType: [{ issueType: 'Bug', workflow: bugWorkflow }] }),
      );

      const workflow = await service.getWorkflow(
        'project-1',
        makeUser({ role: Role.ADMIN }),
        'Bug',
      );

      expect(workflow).toEqual(bugWorkflow);
    });
  });

  describe('updateWorkflow', () => {
    const validDto = {
      statuses: [
        { name: 'Backlog', category: StatusCategory.TODO },
        { name: 'Building', category: StatusCategory.IN_PROGRESS },
        { name: 'Shipped', category: StatusCategory.DONE },
      ],
      transitions: [
        { from: 'Backlog', to: 'Building' },
        { from: 'Building', to: 'Shipped' },
      ],
      initialStatus: 'Backlog',
    };

    it('rejects a non-owning, non-Admin caller', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateWorkflow(
          'project-1',
          validDto,
          makeUser({ id: OTHER_DEV_ID, role: Role.MANAGER }),
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects duplicate status names', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      const dto = {
        ...validDto,
        statuses: [...validDto.statuses, { name: 'Backlog', category: StatusCategory.TODO }],
      };
      await expect(
        service.updateWorkflow('project-1', dto, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an initialStatus that is not one of the statuses', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      const dto = { ...validDto, initialStatus: 'Nonexistent' };
      await expect(
        service.updateWorkflow('project-1', dto, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a transition that references an unknown status', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      const dto = {
        ...validDto,
        transitions: [...validDto.transitions, { from: 'Building', to: 'Ghost' }],
      };
      await expect(
        service.updateWorkflow('project-1', dto, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects dropping a status still held by an active task', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      taskModel.distinct.mockResolvedValue(['Todo']);

      await expect(
        service.updateWorkflow('project-1', validDto, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(ConflictException);
      expect(projectsRepository.updateById).not.toHaveBeenCalled();
    });

    it('saves a valid workflow and returns it', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      taskModel.distinct.mockResolvedValue([]);
      projectsRepository.updateById.mockResolvedValue(makeProject({ workflow: validDto }));

      const result = await service.updateWorkflow(
        'project-1',
        validDto,
        makeUser({ role: Role.ADMIN }),
      );

      expect(result).toEqual(validDto);
      expect(projectsRepository.updateById).toHaveBeenCalledWith('project-1', {
        workflow: validDto,
      });
    });

    it('with an issueType, saves into workflowsByType instead of the project-wide workflow', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ workflowsByType: [] }));
      taskModel.distinct.mockResolvedValue([]);
      projectsRepository.updateById.mockResolvedValue(
        makeProject({ workflowsByType: [{ issueType: 'Bug', workflow: validDto }] }),
      );

      const result = await service.updateWorkflow(
        'project-1',
        validDto,
        makeUser({ role: Role.ADMIN }),
        'Bug',
      );

      expect(result).toEqual(validDto);
      expect(projectsRepository.updateById).toHaveBeenCalledWith('project-1', {
        workflowsByType: [{ issueType: 'Bug', workflow: validDto }],
      });
      // Scopes the orphan check to that issue type only.
      expect(taskModel.distinct).toHaveBeenCalledWith(
        'status',
        expect.objectContaining({ issueType: 'Bug' }),
      );
    });

    it('with an issueType, replaces an existing override for that type rather than duplicating it', async () => {
      const oldWorkflow = { statuses: [], transitions: [], initialStatus: 'Old' };
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ workflowsByType: [{ issueType: 'Bug', workflow: oldWorkflow }] }),
      );
      taskModel.distinct.mockResolvedValue([]);
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.updateWorkflow('project-1', validDto, makeUser({ role: Role.ADMIN }), 'Bug');

      expect(projectsRepository.updateById).toHaveBeenCalledWith('project-1', {
        workflowsByType: [{ issueType: 'Bug', workflow: validDto }],
      });
    });
  });

  describe('resetWorkflow', () => {
    it('is a no-op returning the default when the project already has no custom workflow', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ workflow: null }));

      const result = await service.resetWorkflow('project-1', makeUser({ role: Role.ADMIN }));

      expect(result).toEqual(DEFAULT_WORKFLOW);
      expect(projectsRepository.updateById).not.toHaveBeenCalled();
    });

    it('rejects when an active task holds a status the default workflow does not have', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          workflow: {
            statuses: [{ name: 'Backlog', category: StatusCategory.TODO }],
            transitions: [],
            initialStatus: 'Backlog',
          },
        }),
      );
      taskModel.distinct.mockResolvedValue(['Backlog']);

      await expect(
        service.resetWorkflow('project-1', makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(ConflictException);
    });

    it('clears the custom workflow when every active task already matches a default status', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          workflow: {
            statuses: [{ name: 'Todo', category: StatusCategory.TODO }],
            transitions: [],
            initialStatus: 'Todo',
          },
        }),
      );
      taskModel.distinct.mockResolvedValue([]);
      projectsRepository.updateById.mockResolvedValue(makeProject({ workflow: null }));

      const result = await service.resetWorkflow('project-1', makeUser({ role: Role.ADMIN }));

      expect(result).toEqual(DEFAULT_WORKFLOW);
      expect(projectsRepository.updateById).toHaveBeenCalledWith('project-1', { workflow: null });
    });

    it('with an issueType that has no override, is a no-op returning the project fallback', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ workflow: null, workflowsByType: [] }),
      );

      const result = await service.resetWorkflow(
        'project-1',
        makeUser({ role: Role.ADMIN }),
        'Bug',
      );

      expect(result).toEqual(DEFAULT_WORKFLOW);
      expect(projectsRepository.updateById).not.toHaveBeenCalled();
    });

    it('with an issueType that has an override, removes just that entry and returns the fallback', async () => {
      const bugWorkflow = { statuses: [], transitions: [], initialStatus: 'X' };
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          workflow: null,
          workflowsByType: [{ issueType: 'Bug', workflow: bugWorkflow }],
        }),
      );
      taskModel.distinct.mockResolvedValue([]);
      projectsRepository.updateById.mockResolvedValue(makeProject());

      const result = await service.resetWorkflow(
        'project-1',
        makeUser({ role: Role.ADMIN }),
        'Bug',
      );

      expect(result).toEqual(DEFAULT_WORKFLOW);
      expect(projectsRepository.updateById).toHaveBeenCalledWith('project-1', {
        workflowsByType: [],
      });
    });
  });

  describe('assertUserCanManageOrGranted / memberHasCapability', () => {
    it('passes for a same-org Admin regardless of grants', async () => {
      const project = makeProject({ members: [] });
      await expect(
        service.assertUserCanManageOrGranted(
          project,
          makeUser({ role: Role.ADMIN }),
          'canDeleteTask',
        ),
      ).resolves.toBeUndefined();
    });

    it('passes for the owning Manager regardless of grants', async () => {
      const project = makeProject({ members: [] });
      await expect(
        service.assertUserCanManageOrGranted(
          project,
          makeUser({ id: MANAGER_ID, role: Role.MANAGER }),
          'canDeleteTask',
        ),
      ).resolves.toBeUndefined();
    });

    it('passes for a non-owning member who holds the matching grant', async () => {
      const project = makeProject({ members: [makeMember(DEV_ID, { canCreateTask: true })] });
      await expect(
        service.assertUserCanManageOrGranted(
          project,
          makeUser({ id: DEV_ID, role: Role.DEVELOPER }),
          'canCreateTask',
        ),
      ).resolves.toBeUndefined();
    });

    it('rejects a non-owning member who holds a DIFFERENT grant than the one being checked', async () => {
      const project = makeProject({ members: [makeMember(DEV_ID, { canCreateTask: true })] });
      await expect(
        service.assertUserCanManageOrGranted(
          project,
          makeUser({ id: DEV_ID, role: Role.DEVELOPER }),
          'canDeleteTask',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects a non-member regardless of any stray permissions data', async () => {
      const project = makeProject({ members: [makeMember(DEV_ID, { canCreateTask: true })] });
      await expect(
        service.assertUserCanManageOrGranted(
          project,
          makeUser({ id: OTHER_DEV_ID, role: Role.DEVELOPER }),
          'canCreateTask',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('memberHasCapability returns false for a member with no permissions set', () => {
      const project = makeProject({ members: [makeMember(DEV_ID, null)] });
      expect(service.memberHasCapability(project, { id: DEV_ID }, 'canCreateTask')).toBe(false);
    });

    it('memberHasCapability: a custom role permission applies to a member, never to a non-member', () => {
      const qa = {
        id: DEV_ID,
        rolePermissions: { ...NO_ROLE_PERMS, canChangeAnyTaskStatus: true },
      };
      const member = makeProject({ members: [makeMember(DEV_ID, null)] });
      const nonMember = makeProject({ members: [] });
      expect(service.memberHasCapability(member, qa, 'canChangeAnyTaskStatus')).toBe(true);
      expect(service.memberHasCapability(member, qa, 'canDeleteTask')).toBe(false);
      expect(service.memberHasCapability(nonMember, qa, 'canChangeAnyTaskStatus')).toBe(false);
    });

    it('a scheme grant lets a Developer with no member flag pass, when the project has a scheme assigned', async () => {
      const project = makeProject({
        members: [],
        permissionSchemeId: { toString: () => 'scheme-1' },
      });
      permissionSchemesService.findByIdOrNull.mockResolvedValue({
        grants: [{ action: 'CreateIssue', allowedRoles: [Role.DEVELOPER], allowedUserIds: [] }],
      } as never);
      await expect(
        service.assertUserCanManageOrGranted(
          project,
          makeUser({ id: DEV_ID, role: Role.DEVELOPER }),
          'canCreateTask',
        ),
      ).resolves.toBeUndefined();
    });

    it('a project with no scheme assigned is unaffected by this feature (regression)', async () => {
      const project = makeProject({ members: [], permissionSchemeId: null });
      await expect(
        service.assertUserCanManageOrGranted(
          project,
          makeUser({ id: DEV_ID, role: Role.DEVELOPER }),
          'canCreateTask',
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(permissionSchemesService.findByIdOrNull).not.toHaveBeenCalled();
    });
  });

  describe('setMemberPermissions', () => {
    it('rejects a non-owning, non-Admin caller', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ members: [makeMember(DEV_ID)] }),
      );
      await expect(
        service.setMemberPermissions(
          'project-1',
          DEV_ID,
          { canCreateTask: true },
          makeUser({ id: OTHER_DEV_ID, role: Role.MANAGER }),
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects targeting the project owner', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ members: [makeMember(DEV_ID)] }),
      );
      await expect(
        service.setMemberPermissions(
          'project-1',
          MANAGER_ID,
          { canCreateTask: true },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects targeting a non-member', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ members: [] }));
      await expect(
        service.setMemberPermissions(
          'project-1',
          DEV_ID,
          { canCreateTask: true },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it("merges a partial patch onto the member's existing permissions rather than replacing wholesale", async () => {
      projectsRepository.findByIdActive
        .mockResolvedValueOnce(
          makeProject({ members: [makeMember(DEV_ID, { canCreateTask: true })] }),
        )
        .mockResolvedValueOnce(makeProject({ members: [makeMember(DEV_ID)] }));

      await service.setMemberPermissions(
        'project-1',
        DEV_ID,
        { canManageSprints: true },
        makeUser({ role: Role.ADMIN }),
      );

      expect(projectsRepository.setMemberPermissions).toHaveBeenCalledWith('project-1', DEV_ID, {
        canCreateTask: true,
        canEditAnyTask: false,
        canDeleteTask: false,
        canChangeAnyTaskStatus: false,
        canManageSprints: true,
        canManageProject: false,
      });
    });

    it('a same-org Admin can grant on a project they do not own', async () => {
      projectsRepository.findByIdActive
        .mockResolvedValueOnce(makeProject({ members: [makeMember(DEV_ID)] }))
        .mockResolvedValueOnce(makeProject({ members: [makeMember(DEV_ID)] }));

      await expect(
        service.setMemberPermissions(
          'project-1',
          DEV_ID,
          { canCreateTask: true },
          makeUser({ role: Role.ADMIN }),
        ),
      ).resolves.toBeDefined();
    });
  });

  describe('listLabels', () => {
    it('returns the distinct labels already in use on the project (view access only)', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      taskModel.distinct.mockResolvedValue(['bug', 'urgent']);

      const labels = await service.listLabels('project-1', makeUser({ role: Role.ADMIN }));

      expect(labels).toEqual(['bug', 'urgent']);
    });

    it('denies a non-member Developer', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      projectsRepository.isMember.mockReturnValue(false);

      await expect(
        service.listLabels('project-1', makeUser({ id: DEV_ID, role: Role.DEVELOPER })),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('updateComponents', () => {
    it('rejects a non-owning, non-Admin caller', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateComponents(
          'project-1',
          { names: ['Frontend'] },
          makeUser({ id: OTHER_DEV_ID, role: Role.MANAGER }),
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects duplicate names', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateComponents(
          'project-1',
          { names: ['Frontend', 'Frontend'] },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects removing a component still used by an active task', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ components: ['Frontend', 'API'] }),
      );
      taskModel.distinct.mockResolvedValue(['API']);

      await expect(
        service.updateComponents(
          'project-1',
          { names: ['Frontend'] },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(ConflictException);
      expect(projectsRepository.updateById).not.toHaveBeenCalled();
    });

    it('saves a valid component list', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ components: [] }));
      taskModel.distinct.mockResolvedValue([]);
      projectsRepository.updateById.mockResolvedValue(
        makeProject({ components: ['Frontend', 'API'] }),
      );

      await service.updateComponents(
        'project-1',
        { names: ['Frontend', 'API'] },
        makeUser({ role: Role.ADMIN }),
      );

      expect(projectsRepository.updateById).toHaveBeenCalledWith('project-1', {
        components: ['Frontend', 'API'],
        componentLeads: [],
      });
    });
  });

  describe('updateIssueTypes', () => {
    const validTypes: IssueTypeDefinitionDto[] = [
      { name: 'Epic', level: IssueTypeLevel.EPIC, icon: 'Zap', color: 'purple' },
      { name: 'Task', level: IssueTypeLevel.STANDARD, icon: 'CheckSquare', color: 'blue' },
      { name: 'Chore', level: IssueTypeLevel.STANDARD, icon: 'Wrench', color: 'slate' },
      { name: 'Sub-task', level: IssueTypeLevel.SUBTASK, icon: 'ListChecks', color: 'slate' },
    ];

    it('rejects a non-owning, non-Admin caller', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateIssueTypes(
          'project-1',
          { issueTypes: validTypes },
          makeUser({ id: OTHER_DEV_ID, role: Role.MANAGER }),
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects a list missing the Epic level', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      const withoutEpic = validTypes.filter((t) => t.level !== IssueTypeLevel.EPIC);
      await expect(
        service.updateIssueTypes(
          'project-1',
          { issueTypes: withoutEpic },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects renaming the Epic-level type away from "Epic"', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      const renamed = validTypes.map((t) =>
        t.level === IssueTypeLevel.EPIC ? { ...t, name: 'Initiative' } : t,
      );
      await expect(
        service.updateIssueTypes(
          'project-1',
          { issueTypes: renamed },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a list with no Standard-level type', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      const withoutStandard = validTypes.filter((t) => t.level !== IssueTypeLevel.STANDARD);
      await expect(
        service.updateIssueTypes(
          'project-1',
          { issueTypes: withoutStandard },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects duplicate names', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      const duplicated = [...validTypes, { ...validTypes[1]! }];
      await expect(
        service.updateIssueTypes(
          'project-1',
          { issueTypes: duplicated },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects removing a Standard-level type still used by an active task', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      taskModel.distinct.mockResolvedValue(['Bug']);
      await expect(
        service.updateIssueTypes(
          'project-1',
          { issueTypes: validTypes },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(ConflictException);
      expect(projectsRepository.updateById).not.toHaveBeenCalled();
    });

    it('saves a valid, customized issue type list (adds a Standard type, keeps Epic/Sub-task fixed)', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      taskModel.distinct.mockResolvedValue([]);
      projectsRepository.updateById.mockResolvedValue(makeProject({ issueTypes: validTypes }));

      await service.updateIssueTypes(
        'project-1',
        { issueTypes: validTypes },
        makeUser({ role: Role.ADMIN }),
      );

      expect(projectsRepository.updateById).toHaveBeenCalledWith('project-1', {
        issueTypes: validTypes,
      });
    });
  });

  describe('updateCustomFields', () => {
    it('rejects a non-owning, non-Admin caller', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateCustomFields(
          'project-1',
          { fields: [{ name: 'Severity', type: CustomFieldType.TEXT, required: false }] },
          makeUser({ id: OTHER_DEV_ID, role: Role.MANAGER }),
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('assigns a fresh id to a new field definition', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ customFields: [] }));
      taskModel.countDocuments.mockResolvedValue(0);
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.updateCustomFields(
        'project-1',
        { fields: [{ name: 'Severity', type: CustomFieldType.TEXT, required: false }] },
        makeUser({ role: Role.ADMIN }),
      );

      const [, patch] = projectsRepository.updateById.mock.calls[0]!;
      expect(patch.customFields).toHaveLength(1);
      expect(patch.customFields![0]).toMatchObject({
        name: 'Severity',
        type: CustomFieldType.TEXT,
      });
      expect(patch.customFields![0]!.id).toEqual(expect.any(String));
    });

    it("rejects changing an existing field's type", async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          customFields: [
            {
              id: 'f-1',
              name: 'Severity',
              type: CustomFieldType.TEXT,
              required: false,
              options: null,
            },
          ],
        }),
      );

      await expect(
        service.updateCustomFields(
          'project-1',
          {
            fields: [
              { id: 'f-1', name: 'Severity', type: CustomFieldType.NUMBER, required: false },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an id that does not exist on the project', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ customFields: [] }));

      await expect(
        service.updateCustomFields(
          'project-1',
          {
            fields: [
              {
                id: 'does-not-exist',
                name: 'Severity',
                type: CustomFieldType.TEXT,
                required: false,
              },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects duplicate field names', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ customFields: [] }));

      await expect(
        service.updateCustomFields(
          'project-1',
          {
            fields: [
              { name: 'Severity', type: CustomFieldType.TEXT, required: false },
              { name: 'Severity', type: CustomFieldType.NUMBER, required: false },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects removing a field still holding a value on an active task', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          customFields: [
            {
              id: 'f-1',
              name: 'Severity',
              type: CustomFieldType.TEXT,
              required: false,
              options: null,
            },
          ],
        }),
      );
      taskModel.countDocuments.mockResolvedValue(1);

      await expect(
        service.updateCustomFields('project-1', { fields: [] }, makeUser({ role: Role.ADMIN })),
      ).rejects.toThrow(ConflictException);
      expect(projectsRepository.updateById).not.toHaveBeenCalled();
    });

    it('allows removing a field nobody has a value for', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          customFields: [
            {
              id: 'f-1',
              name: 'Severity',
              type: CustomFieldType.TEXT,
              required: false,
              options: null,
            },
          ],
        }),
      );
      taskModel.countDocuments.mockResolvedValue(0);
      projectsRepository.updateById.mockResolvedValue(makeProject({ customFields: [] }));

      await expect(
        service.updateCustomFields('project-1', { fields: [] }, makeUser({ role: Role.ADMIN })),
      ).resolves.toBeDefined();
      expect(projectsRepository.updateById).toHaveBeenCalledWith('project-1', {
        customFields: [],
        customFieldOverridesByType: [],
      });
    });

    it("preserves an existing field's id when only its name/required is edited", async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          customFields: [
            {
              id: 'f-1',
              name: 'Severity',
              type: CustomFieldType.TEXT,
              required: false,
              options: null,
            },
          ],
        }),
      );
      taskModel.countDocuments.mockResolvedValue(0);
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.updateCustomFields(
        'project-1',
        {
          fields: [
            { id: 'f-1', name: 'Severity Level', type: CustomFieldType.TEXT, required: true },
          ],
        },
        makeUser({ role: Role.ADMIN }),
      );

      const [, patch] = projectsRepository.updateById.mock.calls[0]!;
      expect(patch.customFields![0]).toMatchObject({
        id: 'f-1',
        name: 'Severity Level',
        required: true,
      });
    });

    it('prunes a removed field id from every per-issue-type override', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          customFields: [
            {
              id: 'f-1',
              name: 'Severity',
              type: CustomFieldType.TEXT,
              required: false,
              options: null,
            },
            {
              id: 'f-2',
              name: 'Root Cause',
              type: CustomFieldType.TEXT,
              required: false,
              options: null,
            },
          ],
          customFieldOverridesByType: [
            {
              issueType: 'Bug',
              hiddenFieldIds: ['f-1'],
              requiredFieldIds: ['f-2'],
              optionalFieldIds: [],
            },
          ],
        }),
      );
      taskModel.countDocuments.mockResolvedValue(0);
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.updateCustomFields(
        'project-1',
        {
          fields: [{ id: 'f-2', name: 'Root Cause', type: CustomFieldType.TEXT, required: false }],
        },
        makeUser({ role: Role.ADMIN }),
      );

      const [, patch] = projectsRepository.updateById.mock.calls[0]!;
      expect(patch.customFieldOverridesByType).toEqual([
        { issueType: 'Bug', hiddenFieldIds: [], requiredFieldIds: ['f-2'], optionalFieldIds: [] },
      ]);
    });
  });

  describe('getEffectiveCustomFields', () => {
    const FIELDS = [
      { id: 'f-1', name: 'Severity', type: CustomFieldType.TEXT, required: false, options: null },
      { id: 'f-2', name: 'Root Cause', type: CustomFieldType.TEXT, required: false, options: null },
    ];

    it('returns customFields untouched when issueType is omitted (regression)', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ customFields: FIELDS }));

      const result = await service.getEffectiveCustomFields(
        'project-1',
        makeUser({ role: Role.ADMIN }),
      );

      expect(result).toEqual(FIELDS);
    });

    it('applies a configured override for the given issueType', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          customFields: FIELDS,
          customFieldOverridesByType: [
            {
              issueType: 'Bug',
              hiddenFieldIds: ['f-1'],
              requiredFieldIds: [],
              optionalFieldIds: [],
            },
          ],
        }),
      );

      const result = await service.getEffectiveCustomFields(
        'project-1',
        makeUser({ role: Role.ADMIN }),
        'Bug',
      );

      expect(result.map((f) => f.id)).toEqual(['f-2']);
    });
  });

  describe('customFieldOverride CRUD', () => {
    const FIELDS = [
      { id: 'f-1', name: 'Severity', type: CustomFieldType.TEXT, required: false, options: null },
    ];

    it('getCustomFieldOverride returns empty lists when nothing is configured', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ customFields: FIELDS }));

      const result = await service.getCustomFieldOverride(
        'project-1',
        makeUser({ role: Role.ADMIN }),
        'Bug',
      );

      expect(result).toEqual({
        issueType: 'Bug',
        hiddenFieldIds: [],
        requiredFieldIds: [],
        optionalFieldIds: [],
      });
    });

    it('updateCustomFieldOverride rejects a non-owning, non-Admin caller', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ customFields: FIELDS }));

      await expect(
        service.updateCustomFieldOverride(
          'project-1',
          { hiddenFieldIds: ['f-1'] },
          makeUser({ id: OTHER_DEV_ID, role: Role.MANAGER }),
          'Bug',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('updateCustomFieldOverride rejects an unknown field id', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ customFields: FIELDS }));

      await expect(
        service.updateCustomFieldOverride(
          'project-1',
          { hiddenFieldIds: ['does-not-exist'] },
          makeUser({ role: Role.ADMIN }),
          'Bug',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('updateCustomFieldOverride rejects a field forced both required and optional', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ customFields: FIELDS }));

      await expect(
        service.updateCustomFieldOverride(
          'project-1',
          { requiredFieldIds: ['f-1'], optionalFieldIds: ['f-1'] },
          makeUser({ role: Role.ADMIN }),
          'Bug',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('updateCustomFieldOverride saves a valid override, replacing any prior one for that type', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          customFields: FIELDS,
          customFieldOverridesByType: [
            { issueType: 'Bug', hiddenFieldIds: [], requiredFieldIds: [], optionalFieldIds: [] },
          ],
        }),
      );
      projectsRepository.updateById.mockResolvedValue(makeProject());

      const result = await service.updateCustomFieldOverride(
        'project-1',
        { hiddenFieldIds: ['f-1'] },
        makeUser({ role: Role.ADMIN }),
        'Bug',
      );

      expect(result).toEqual({
        issueType: 'Bug',
        hiddenFieldIds: ['f-1'],
        requiredFieldIds: [],
        optionalFieldIds: [],
      });
      const [, patch] = projectsRepository.updateById.mock.calls[0]!;
      expect(patch.customFieldOverridesByType).toEqual([result]);
    });

    it('resetCustomFieldOverride removes the override for that issueType only', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          customFields: FIELDS,
          customFieldOverridesByType: [
            {
              issueType: 'Bug',
              hiddenFieldIds: ['f-1'],
              requiredFieldIds: [],
              optionalFieldIds: [],
            },
            {
              issueType: 'Story',
              hiddenFieldIds: [],
              requiredFieldIds: ['f-1'],
              optionalFieldIds: [],
            },
          ],
        }),
      );
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.resetCustomFieldOverride('project-1', makeUser({ role: Role.ADMIN }), 'Bug');

      const [, patch] = projectsRepository.updateById.mock.calls[0]!;
      expect(patch.customFieldOverridesByType).toEqual([
        { issueType: 'Story', hiddenFieldIds: [], requiredFieldIds: ['f-1'], optionalFieldIds: [] },
      ]);
    });
  });

  describe('updateAutomationRules', () => {
    const VALID_RULE = {
      name: 'Auto-label bugs',
      enabled: true,
      trigger: { type: AutomationTriggerType.ISSUE_CREATED },
      conditions: [],
      actions: [{ type: AutomationActionType.ADD_LABELS, value: 'triage' }],
    };

    it('rejects a non-owning, non-Admin caller', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateAutomationRules(
          'project-1',
          { rules: [VALID_RULE] },
          makeUser({ id: OTHER_DEV_ID, role: Role.MANAGER }),
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects a StatusChanged trigger with a status not in the workflow', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateAutomationRules(
          'project-1',
          {
            rules: [
              {
                ...VALID_RULE,
                trigger: { type: AutomationTriggerType.STATUS_CHANGED, toStatus: 'Nope' },
              },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('accepts a StatusChanged trigger targeting a real workflow status', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await expect(
        service.updateAutomationRules(
          'project-1',
          {
            rules: [
              {
                ...VALID_RULE,
                trigger: { type: AutomationTriggerType.STATUS_CHANGED, toStatus: 'Done' },
              },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).resolves.toBeDefined();
    });

    it('rejects a condition referencing an unknown component', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ components: ['API'] }));
      await expect(
        service.updateAutomationRules(
          'project-1',
          {
            rules: [
              {
                ...VALID_RULE,
                conditions: [{ field: AutomationConditionField.COMPONENT, value: 'Frontend' }],
              },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a SetAssignee action targeting a non-member', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateAutomationRules(
          'project-1',
          {
            rules: [
              {
                ...VALID_RULE,
                actions: [{ type: AutomationActionType.SET_ASSIGNEE, value: 'not-a-member' }],
              },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('accepts a SetAssignee action targeting a real project member', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({ members: [makeMember(DEV_ID)] }),
      );
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await expect(
        service.updateAutomationRules(
          'project-1',
          {
            rules: [
              {
                ...VALID_RULE,
                actions: [{ type: AutomationActionType.SET_ASSIGNEE, value: DEV_ID }],
              },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).resolves.toBeDefined();
    });

    it('rejects a SetStatus action targeting a status not in the workflow', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateAutomationRules(
          'project-1',
          {
            rules: [
              {
                ...VALID_RULE,
                actions: [{ type: AutomationActionType.SET_STATUS, value: 'Nope' }],
              },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects duplicate rule names', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateAutomationRules(
          'project-1',
          { rules: [VALID_RULE, VALID_RULE] },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an id that does not exist on the project', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ automationRules: [] }));
      await expect(
        service.updateAutomationRules(
          'project-1',
          { rules: [{ ...VALID_RULE, id: 'does-not-exist' }] },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('assigns a fresh id to a new rule', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject({ automationRules: [] }));
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.updateAutomationRules(
        'project-1',
        { rules: [VALID_RULE] },
        makeUser({ role: Role.ADMIN }),
      );

      const [, patch] = projectsRepository.updateById.mock.calls[0]!;
      expect(patch.automationRules).toHaveLength(1);
      expect(patch.automationRules![0]!.id).toEqual(expect.any(String));
    });

    it("preserves an existing rule's id when only its name is edited", async () => {
      projectsRepository.findByIdActive.mockResolvedValue(
        makeProject({
          automationRules: [{ id: 'r-1', ...VALID_RULE }],
        }),
      );
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.updateAutomationRules(
        'project-1',
        { rules: [{ ...VALID_RULE, id: 'r-1', name: 'Auto-label bugs v2' }] },
        makeUser({ role: Role.ADMIN }),
      );

      const [, patch] = projectsRepository.updateById.mock.calls[0]!;
      expect(patch.automationRules![0]).toMatchObject({ id: 'r-1', name: 'Auto-label bugs v2' });
    });

    it("persists a StatusChanged trigger's fromStatus onto the saved rule (regression: it was validated but silently dropped)", async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.updateAutomationRules(
        'project-1',
        {
          rules: [
            {
              ...VALID_RULE,
              trigger: {
                type: AutomationTriggerType.STATUS_CHANGED,
                toStatus: 'Done',
                fromStatus: 'Review',
              },
            },
          ],
        },
        makeUser({ role: Role.ADMIN }),
      );

      const [, patch] = projectsRepository.updateById.mock.calls[0]!;
      expect(patch.automationRules![0]!.trigger).toMatchObject({
        toStatus: 'Done',
        fromStatus: 'Review',
      });
    });
  });

  describe('updateNotificationScheme', () => {
    it('rejects a non-owning, non-Admin caller', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateNotificationScheme(
          'project-1',
          { rules: [] },
          makeUser({ id: OTHER_DEV_ID, role: Role.MANAGER }),
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('saves an empty scheme (regression: every existing project has no scheme)', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.updateNotificationScheme(
        'project-1',
        { rules: [] },
        makeUser({ role: Role.ADMIN }),
      );

      expect(projectsRepository.updateById).toHaveBeenCalledWith('project-1', {
        notificationScheme: [],
      });
    });

    it('saves a valid rule targeting a role over a channel', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      projectsRepository.updateById.mockResolvedValue(makeProject());

      await service.updateNotificationScheme(
        'project-1',
        {
          rules: [
            {
              event: NotificationSchemeEvent.COMMENTED,
              notifyRoles: [Role.MANAGER],
              channels: [NotificationChannel.IN_APP],
            },
          ],
        },
        makeUser({ role: Role.ADMIN }),
      );

      const [, patch] = projectsRepository.updateById.mock.calls[0]!;
      expect(patch.notificationScheme).toEqual([
        {
          event: NotificationSchemeEvent.COMMENTED,
          notifyRoles: [Role.MANAGER],
          channels: [NotificationChannel.IN_APP],
        },
      ]);
    });

    it('rejects a duplicate entry for the same event', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateNotificationScheme(
          'project-1',
          {
            rules: [
              {
                event: NotificationSchemeEvent.ASSIGNED,
                notifyRoles: [Role.MANAGER],
                channels: [NotificationChannel.IN_APP],
              },
              {
                event: NotificationSchemeEvent.ASSIGNED,
                notifyRoles: [Role.ADMIN],
                channels: [NotificationChannel.EMAIL],
              },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects roles selected with zero channels', async () => {
      projectsRepository.findByIdActive.mockResolvedValue(makeProject());
      await expect(
        service.updateNotificationScheme(
          'project-1',
          {
            rules: [
              {
                event: NotificationSchemeEvent.SPRINT_STARTED,
                notifyRoles: [Role.MANAGER],
                channels: [],
              },
            ],
          },
          makeUser({ role: Role.ADMIN }),
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
