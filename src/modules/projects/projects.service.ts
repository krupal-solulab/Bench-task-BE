import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, Types } from 'mongoose';
import { CacheService } from '../../redis/cache.service';
import { BoardType } from '../../common/enums/board-type.enum';
import { dashboardCachePattern } from '../../common/utils/cache-key.util';
import { buildPaginationMeta } from '../../common/utils/pagination.util';
import { extractId } from '../../common/utils/mongo.util';
import { requireOrgId } from '../../common/utils/auth-user.util';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { PaginatedResponseDto } from '../../common/dto/paginated-response.dto';
import {
  ORG_ROLES,
  OrgRole,
  PROJECT_MEMBER_ROLES,
  ProjectMemberRole,
  Role,
} from '../../common/enums/role.enum';
import { ProjectStatus } from '../../common/enums/project-status.enum';
import { StatusCategory } from '../../common/enums/status-category.enum';
import { IssueType, IssueTypeLevel } from '../../common/enums/issue-type.enum';
import { TaskPriority } from '../../common/enums/task-priority.enum';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { UsersRepository } from '../users/users.repository';
import { UserDocument } from '../users/schemas/user.schema';
import { Task, TaskDocument } from '../tasks/schemas/task.schema';
import {
  TaskActivity,
  TaskActivityAction,
  TaskActivityDocument,
} from '../tasks/schemas/task-activity.schema';
import { Comment, CommentDocument } from '../comments/schemas/comment.schema';
import { Sprint, SprintDocument } from '../sprints/schemas/sprint.schema';
import {
  ProjectCategory,
  ProjectCategoryDocument,
} from '../project-categories/schemas/project-category.schema';
import { ListTasksDto } from '../tasks/dto/list-tasks.dto';
import { buildTaskListFilter, buildTaskListSort } from '../tasks/utils/task-filter.util';
import { ProjectsRepository } from './projects.repository';
import {
  ComponentLead,
  DefaultApprovers,
  Project,
  ProjectDocument,
} from './schemas/project.schema';
import { ProjectActivityAction } from './schemas/project-activity.schema';
import { isLegalProjectTransition, legalProjectTransitions } from './project-status.rules';
import {
  DEFAULT_WORKFLOW,
  Workflow,
  resolveWorkflow,
  categoryOf,
  assertValidWorkflowShape,
  toWorkflowTransitions,
} from './schemas/workflow.schema';
import { CfdPoint, CfdTaskHistory, computeCfd } from './cfd-report.util';
import { computeCycleTime } from './cycle-time.util';
import {
  GrantableCapability,
  MemberPermissions,
  NO_PERMISSIONS,
  resolveMemberPermissions,
} from './schemas/member-permissions.schema';
import { CustomRolesService } from '../custom-roles/custom-roles.service';
import { PutWorkflowDto } from './dto/put-workflow.dto';
import {
  CustomFieldDefinition,
  CustomFieldOverrideByType,
  resolveCustomFields,
  assertValidCustomFieldOverride,
} from './schemas/custom-field.schema';
import { PutComponentsDto } from './dto/put-components.dto';
import { PatchComponentLeadDto } from './dto/patch-component-lead.dto';
import { PatchDefaultApproversDto } from './dto/patch-default-approvers.dto';
import { PutCustomFieldsDto } from './dto/put-custom-fields.dto';
import { PutCustomFieldOverrideDto } from './dto/put-custom-field-override.dto';
import { PutIssueTypesDto } from './dto/put-issue-types.dto';
import { IssueTypeDefinition, resolveIssueTypes } from './schemas/issue-type.schema';
import {
  AutomationActionType,
  AutomationConditionField,
  AutomationRule,
  AutomationTriggerType,
} from './schemas/automation-rule.schema';
import { AutomationRuleDto, PutAutomationRulesDto } from './dto/put-automation-rules.dto';
import {
  NotificationSchemeRule,
  assertValidNotificationScheme,
} from './schemas/notification-scheme.schema';
import { PutNotificationSchemeDto } from './dto/put-notification-scheme.dto';
import { SlaPolicyEntry, resolveSlaPolicy } from './schemas/sla-policy.schema';
import { PutSlaPolicyDto } from './dto/put-sla-policy.dto';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { ListProjectsDto } from './dto/list-projects.dto';
import { PatchPermissionSchemeDto } from './dto/patch-permission-scheme.dto';
import { PermissionSchemesService } from '../../permission-schemes/permission-schemes.service';
import {
  SchemeAction,
  schemeGrants,
} from '../../permission-schemes/schemas/permission-scheme.schema';
import { PatchSecuritySchemeDto } from './dto/patch-security-scheme.dto';
import { SetRoleAssignmentDto } from './dto/set-role-assignment.dto';
import { SecuritySchemesService } from '../../security-schemes/security-schemes.service';
import { PatchFieldPermissionSchemeDto } from './dto/patch-field-permission-scheme.dto';
import { FieldPermissionSchemesService } from '../../field-permission-schemes/field-permission-schemes.service';
import { TeamsService } from '../teams/teams.service';
import { ProjectRolesService } from '../project-roles/project-roles.service';
import { GranteeContext } from '../../common/utils/grant-matching.util';
import { ProjectRoleAssignment, resolveUserProjectRoleIds } from './schemas/role-assignment.schema';

interface ProjectMemberResponse {
  user: unknown;
  role: 'owner' | 'member';
  joinedAt: Date;
  permissions: MemberPermissions | null;
}

export interface ProjectResponse {
  id: string;
  name: string;
  description: string;
  status: ProjectStatus;
  owner: unknown;
  members: ProjectMemberResponse[];
  startDate: Date;
  dueDate: Date | null;
  taskCount: number;
  key: string | null;
  components: string[];
  componentLeads: Array<{ name: string; leadUserId: string | null }>;
  customFields: CustomFieldDefinition[];
  automationRules: AutomationRule[];
  issueTypes: IssueTypeDefinition[];
  permissionSchemeId: string | null;
  notificationScheme: NotificationSchemeRule[];
  boardType: BoardType;
  roleAssignments: RoleAssignmentResponse[];
  rolePermissionOverrides: Array<{ roleId: string; permissions: MemberPermissions }>;
  defaultApprovers: {
    allowedRoles: Role[];
    allowedUserIds: string[];
    allowedTeamIds: string[];
    allowedProjectRoleIds: string[];
  } | null;
  securitySchemeId: string | null;
  fieldPermissionSchemeId: string | null;
  categoryId: string | null;
  isTemplate: boolean;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RoleAssignmentResponse {
  projectRoleId: string;
  userIds: string[];
  teamIds: string[];
}

@Injectable()
export class ProjectsService {
  constructor(
    private readonly projectsRepository: ProjectsRepository,
    private readonly usersRepository: UsersRepository,
    private readonly cacheService: CacheService,
    private readonly permissionSchemesService: PermissionSchemesService,
    private readonly securitySchemesService: SecuritySchemesService,
    private readonly fieldPermissionSchemesService: FieldPermissionSchemesService,
    private readonly teamsService: TeamsService,
    private readonly projectRolesService: ProjectRolesService,
    @InjectModel(Task.name) private readonly taskModel: Model<TaskDocument>,
    @InjectModel(TaskActivity.name) private readonly taskActivityModel: Model<TaskActivityDocument>,
    @InjectModel(Comment.name) private readonly commentModel: Model<CommentDocument>,
    @InjectModel(Sprint.name) private readonly sprintModel: Model<SprintDocument>,
    @InjectModel(ProjectCategory.name)
    private readonly projectCategoryModel: Model<ProjectCategoryDocument>,
    @InjectModel(Project.name) private readonly projectModel: Model<ProjectDocument>,
    private readonly customRolesService: CustomRolesService,
  ) {}

  async create(dto: CreateProjectDto, actingUser: AuthenticatedUser): Promise<ProjectResponse> {
    const organizationId = requireOrgId(actingUser);
    let ownerId = actingUser.id;

    if (actingUser.role === Role.ADMIN && dto.owner) {
      const owner = await this.usersRepository.findById(dto.owner);
      if (
        !owner ||
        ![Role.ADMIN, Role.MANAGER].includes(owner.role) ||
        extractId(owner.organizationId) !== organizationId
      ) {
        throw new BadRequestException(
          'owner must be an existing Admin or Manager in your organization',
        );
      }
      ownerId = owner.id;
    }

    if (dto.memberIds?.length) {
      await this.assertActiveMemberCandidates(dto.memberIds, organizationId);
    }

    const startDate = dto.startDate ? new Date(dto.startDate) : new Date();
    const dueDate = dto.dueDate ? new Date(dto.dueDate) : undefined;
    this.assertValidDateRange(startDate, dueDate);

    if (dto.key) {
      const taken = await this.projectsRepository.keyExistsInOrg(organizationId, dto.key);
      if (taken) throw new BadRequestException(`Project key "${dto.key}" is already in use`);
    }

    if (dto.categoryId) await this.assertCategoryInOrg(dto.categoryId, organizationId);
    const templateConfig = dto.templateProjectId
      ? await this.loadTemplateConfig(dto.templateProjectId, organizationId, actingUser)
      : {};

    const doc = await this.projectsRepository.create({
      // Spread first so every explicit field below (name, owner, boardType, category...) wins.
      ...templateConfig,
      name: dto.name,
      description: dto.description ?? '',
      owner: new Types.ObjectId(ownerId) as unknown as Types.ObjectId,
      startDate,
      dueDate,
      key: dto.key ?? null,
      ...(dto.boardType ? { boardType: dto.boardType } : {}),
      ...(dto.categoryId !== undefined || !templateConfig.categoryId
        ? { categoryId: dto.categoryId ? new Types.ObjectId(dto.categoryId) : null }
        : {}),
      isTemplate: dto.isTemplate ?? false,
      organizationId: new Types.ObjectId(organizationId),
      members: (dto.memberIds ?? []).map((id) => ({
        user: new Types.ObjectId(id),
        joinedAt: new Date(),
      })),
    });

    await this.projectsRepository.logActivity(doc.id, actingUser.id, ProjectActivityAction.CREATED);
    const populated = await this.projectsRepository.findByIdActive(doc.id);
    await this.invalidateDashboardCache();
    return this.toResponse(populated!);
  }

  async findOneScoped(id: string, actingUser: AuthenticatedUser): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);
    return this.toResponse(project);
  }

  async paginate(query: ListProjectsDto, actingUser: AuthenticatedUser) {
    const scope = this.buildScopeFilter(actingUser);
    const { data, total } = await this.projectsRepository.paginate(query, scope);
    const responses = await Promise.all(data.map((doc) => this.toResponse(doc)));
    return { data: responses, meta: buildPaginationMeta(total, query.page, query.limit) };
  }

  async update(
    id: string,
    dto: UpdateProjectDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const nextStartDate = dto.startDate ? new Date(dto.startDate) : project.startDate;
    const nextDueDate = dto.dueDate ? new Date(dto.dueDate) : project.dueDate;
    this.assertValidDateRange(nextStartDate, nextDueDate);

    // Immutable once set - changing it after issues already carry keys like "OLD-101" would leave
    // historical issue keys inconsistent with the project's new prefix.
    if (dto.key && project.key) {
      throw new ConflictException('This project already has an issue key and it cannot be changed');
    }
    if (dto.key) {
      const taken = await this.projectsRepository.keyExistsInOrg(
        extractId(project.organizationId),
        dto.key,
        project.id,
      );
      if (taken) throw new BadRequestException(`Project key "${dto.key}" is already in use`);
    }

    if (dto.categoryId) {
      await this.assertCategoryInOrg(dto.categoryId, extractId(project.organizationId));
    }

    const updated = await this.projectsRepository.updateById(id, {
      ...(dto.name ? { name: dto.name } : {}),
      ...(dto.description !== undefined ? { description: dto.description } : {}),
      ...(dto.startDate ? { startDate: nextStartDate } : {}),
      ...(dto.dueDate ? { dueDate: nextDueDate } : {}),
      ...(dto.key && !project.key ? { key: dto.key } : {}),
      ...(dto.boardType ? { boardType: dto.boardType } : {}),
      // `null` clears the category; `undefined` (field omitted) leaves it untouched.
      ...(dto.categoryId !== undefined
        ? { categoryId: dto.categoryId ? new Types.ObjectId(dto.categoryId) : null }
        : {}),
      ...(dto.isTemplate !== undefined ? { isTemplate: dto.isTemplate } : {}),
    });
    await this.projectsRepository.logActivity(id, actingUser.id, ProjectActivityAction.UPDATED);
    await this.invalidateDashboardCache();
    return this.toResponse(updated!);
  }

  async updateStatus(
    id: string,
    status: ProjectStatus,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    if (project.status === status) {
      return this.toResponse(project);
    }

    if (!isLegalProjectTransition(project.status, status)) {
      throw new ConflictException(
        `Cannot transition from ${project.status} to ${status}. Allowed: ${legalProjectTransitions(project.status).join(', ') || 'none'}`,
      );
    }

    if (status === ProjectStatus.COMPLETED) {
      const blockingCount = await this.taskModel.countDocuments({
        project: project._id,
        deletedAt: null,
        statusCategory: { $ne: StatusCategory.DONE },
      });
      if (blockingCount > 0) {
        throw new ConflictException(
          `Cannot complete project: ${blockingCount} task(s) are not yet Done`,
        );
      }
    }

    const updated = await this.projectsRepository.updateById(id, { status });
    await this.projectsRepository.logActivity(
      id,
      actingUser.id,
      ProjectActivityAction.STATUS_CHANGED,
      project.status,
      status,
    );
    await this.invalidateDashboardCache();
    return this.toResponse(updated!);
  }

  async softDelete(id: string, actingUser: AuthenticatedUser): Promise<void> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManageStrict(project, actingUser);

    const now = new Date();
    const tasks = await this.taskModel.find({ project: project._id, deletedAt: null }).exec();
    const taskIds = tasks.map((t) => t._id);

    await this.projectsRepository.softDelete(id);
    if (taskIds.length > 0) {
      await this.taskModel.updateMany({ _id: { $in: taskIds } }, { deletedAt: now }).exec();
      await this.commentModel.updateMany({ task: { $in: taskIds } }, { deletedAt: now }).exec();
    }
    await this.sprintModel
      .updateMany({ project: project._id, deletedAt: null }, { deletedAt: now })
      .exec();
    await this.projectsRepository.logActivity(id, actingUser.id, ProjectActivityAction.DELETED);
    await this.invalidateDashboardCache();
  }

  async listMembers(
    id: string,
    query: PaginationQueryDto,
    actingUser: AuthenticatedUser,
  ): Promise<PaginatedResponseDto<ProjectMemberResponse>> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);
    const response = await this.toResponse(project);

    // members is a small, embedded, already-loaded array (not a growing collection), so paginating
    // it in memory here is not the "pull a whole collection into memory" anti-pattern this codebase
    // avoids for dashboard aggregates — it's just slicing a page out of data already fetched.
    const total = response.members.length;
    const start = (query.page - 1) * query.limit;
    const data = response.members.slice(start, start + query.limit);

    return { data, meta: buildPaginationMeta(total, query.page, query.limit) };
  }

  async addMembers(
    id: string,
    userIds: string[],
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);
    await this.assertActiveMemberCandidates(userIds, requireOrgId(actingUser));
    const addedIds = await this.projectsRepository.addMembers(id, userIds);
    for (const addedId of addedIds) {
      await this.projectsRepository.logActivity(
        id,
        actingUser.id,
        ProjectActivityAction.MEMBER_ADDED,
        null,
        addedId,
      );
    }
    const updated = await this.projectsRepository.findByIdActive(id);
    return this.toResponse(updated!);
  }

  /**
   * Active org users who could be added to this project (member-level role, not already a member
   * or the owner) - what the Add member picker offers, so it never lists someone already in.
   */
  async listMemberCandidates(id: string, actingUser: AuthenticatedUser): Promise<UserDocument[]> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    const users = await this.usersRepository.findActiveByRoles(
      requireOrgId(actingUser),
      PROJECT_MEMBER_ROLES,
    );
    return users.filter((u) => !this.projectsRepository.isMember(project, u.id));
  }

  /**
   * Per-project role permissions (Jira-style): every role of the organization with its defaults,
   * this project's override (if any) and what applies here. Visible to anyone who can view it.
   */
  async listRolePermissions(id: string, actingUser: AuthenticatedUser) {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);
    const roles = await this.customRolesService.list(extractId(project.organizationId));
    return roles.map((role) => {
      const override = (project.rolePermissionOverrides ?? []).find(
        (o) => extractId(o.roleId) === role.id,
      );
      return {
        roleId: role.id,
        name: role.name,
        color: role.color,
        builtInRole: role.builtInRole,
        defaults: role.permissions,
        override: override ? resolveMemberPermissions(override) : null,
        effective: override ? resolveMemberPermissions(override) : role.permissions,
      };
    });
  }

  /** Sets (or with null, clears) this project's override of one role's permissions. Admin only -
   * permissions are granted by the organization's Admins, never by people holding them. */
  async setRolePermissionOverride(
    id: string,
    roleId: string,
    permissions: MemberPermissions | null,
    actingUser: AuthenticatedUser,
  ) {
    const project = await this.getActiveOrThrow(id);
    if (!this.isSameOrgAdmin(project, actingUser)) {
      throw new ForbiddenException('Only an Admin can change role permissions');
    }
    this.assertProjectWritable(project);
    const role = await this.customRolesService.findInOrgOrThrow(
      extractId(project.organizationId),
      roleId,
    );
    const rest = (project.rolePermissionOverrides ?? []).filter(
      (o) => extractId(o.roleId) !== role.id,
    );
    const next = permissions
      ? [...rest, { roleId: role._id, permissions: { ...NO_PERMISSIONS, ...permissions } }]
      : rest;
    await this.projectModel
      .updateOne({ _id: project._id }, { rolePermissionOverrides: next })
      .exec();
    return { roleName: role.name, rows: await this.listRolePermissions(id, actingUser) };
  }

  /** For project invites: the project, if `actingUser` may manage its membership. Archived
   * projects are refused only when `forWrite` (they can still have their invites listed). */
  async getManageableProject(
    id: string,
    actingUser: AuthenticatedUser,
    forWrite = true,
  ): Promise<ProjectDocument> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    if (forWrite) this.assertProjectWritable(project);
    return project;
  }

  /** For project invites: null when the project was deleted since the invite was sent. */
  async findActiveProject(id: string): Promise<ProjectDocument | null> {
    return this.projectsRepository.findByIdActive(id);
  }

  /** Joins an accepted invitee to the project, logged as added by whoever invited them. */
  async addMemberFromInvite(projectId: string, userId: string, inviterId: string): Promise<void> {
    const added = await this.projectsRepository.addMembers(projectId, [userId]);
    if (added.length > 0) {
      await this.projectsRepository.logActivity(
        projectId,
        inviterId,
        ProjectActivityAction.MEMBER_ADDED,
        null,
        userId,
      );
    }
  }

  async removeMember(
    id: string,
    userId: string,
    reassignTo: string | undefined,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const openTasks = await this.taskModel
      .find({
        project: project._id,
        assignee: new Types.ObjectId(userId),
        deletedAt: null,
        statusCategory: { $ne: StatusCategory.DONE },
      })
      .exec();

    if (openTasks.length > 0) {
      if (!reassignTo) {
        throw new ConflictException(
          `User has ${openTasks.length} open task(s) in this project. Pass reassignTo to reassign them first.`,
        );
      }
      if (
        !this.projectsRepository.isMember(project, reassignTo) &&
        extractId(project.owner) !== reassignTo
      ) {
        throw new BadRequestException('reassignTo must be the project owner or a member');
      }
      await this.taskModel
        .updateMany(
          { _id: { $in: openTasks.map((t) => t._id) } },
          { assignee: new Types.ObjectId(reassignTo) },
        )
        .exec();
    }

    await this.projectsRepository.removeMember(id, userId);
    await this.projectsRepository.logActivity(
      id,
      actingUser.id,
      ProjectActivityAction.MEMBER_REMOVED,
      userId,
      null,
    );
    const updated = await this.projectsRepository.findByIdActive(id);
    return this.toResponse(updated!);
  }

  /**
   * Grants/revokes a member's extra per-project task/sprint capabilities. Gated by the
   * UNMODIFIED assertCanManage (same-org Admin or owning Manager only) - never by
   * assertUserCanManageOrGranted - so a member holding any grant can never grant themselves or
   * anyone else more capability.
   */
  async setMemberPermissions(
    id: string,
    userId: string,
    patch: Partial<MemberPermissions>,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const ownerId = extractId(project.owner);
    if (userId === ownerId) {
      throw new BadRequestException(
        'The project owner already has full access and cannot be granted or restricted',
      );
    }
    const member = project.members.find((m) => extractId(m.user) === userId);
    if (!member) {
      throw new NotFoundException('User is not a member of this project');
    }

    const next: MemberPermissions = { ...resolveMemberPermissions(member), ...patch };
    await this.projectsRepository.setMemberPermissions(id, userId, next);
    const updated = await this.projectsRepository.findByIdActive(id);
    return this.toResponse(updated!);
  }

  async listActivity(id: string, page: number, limit: number, actingUser: AuthenticatedUser) {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);
    const { data, total } = await this.projectsRepository.paginateActivity(id, page, limit);
    return { data, meta: buildPaginationMeta(total, page, limit) };
  }

  /** `extraFilter` - extra conditions the caller (TasksService, which serves this route) ANDs in,
   * e.g. its issue security-level exclusion. */
  async listTasksForProject(
    id: string,
    query: ListTasksDto,
    actingUser: AuthenticatedUser,
    extraFilter: FilterQuery<TaskDocument> = {},
  ) {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);

    const baseFilter = buildTaskListFilter(query, { project: project._id });
    const filter: FilterQuery<TaskDocument> =
      Object.keys(extraFilter).length > 0 ? { $and: [baseFilter, extraFilter] } : baseFilter;
    const sortOrder = query.sortOrder === 'asc' ? 1 : -1;
    const skip = (query.page - 1) * query.limit;
    const sort = buildTaskListSort(query.sortBy, sortOrder);

    const [data, total] = await Promise.all([
      this.taskModel
        .find(filter)
        .populate('assignee', 'name email role customRoleId isActive')
        .populate('createdBy', 'name email role customRoleId isActive')
        .populate('sprint', 'name')
        .populate('parent', 'title issueKey')
        .sort(sort)
        .skip(skip)
        .limit(query.limit)
        .exec(),
      this.taskModel.countDocuments(filter).exec(),
    ]);

    return { data, meta: buildPaginationMeta(total, query.page, query.limit) };
  }

  /**
   * Every Epic in this project with its linked-issue completion (Search/Dashboards v2's
   * "epic-progress report" gap) - a bulk wrapper around the same direct-linked-issue counting
   * TasksService.epicProgress() already does for one Epic at a time. Duplicated here (rather than
   * injecting TasksRepository) because TasksModule already imports ProjectsModule, so the reverse
   * import would be a circular dependency - this is a small, self-contained count, the same
   * "duplicate a tiny helper across modules to avoid a cycle" trade-off used elsewhere.
   */
  async epicProgressReport(id: string, actingUser: AuthenticatedUser) {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);

    const epics = await this.taskModel
      .find({ project: project._id, issueType: IssueType.EPIC, deletedAt: null })
      .select('title issueKey dueDate createdAt')
      .exec();

    return Promise.all(
      epics.map(async (epic) => {
        const linkedFilter = { parent: epic._id, deletedAt: null };
        const [linkedIssueCount, doneCount] = await Promise.all([
          this.taskModel.countDocuments(linkedFilter),
          this.taskModel.countDocuments({ ...linkedFilter, statusCategory: StatusCategory.DONE }),
        ]);
        return {
          epicId: epic.id,
          issueKey: epic.issueKey,
          title: epic.title,
          // BRD 6.4's Epics View target date + roadmap timeline - reuses the generic Task.dueDate
          // every Epic already has, rather than a duplicate field.
          dueDate: epic.dueDate,
          createdAt: epic.createdAt,
          linkedIssueCount,
          doneCount,
          progress: linkedIssueCount > 0 ? Math.round((doneCount / linkedIssueCount) * 100) : 0,
        };
      }),
    );
  }

  /**
   * Module 9's Cumulative Flow Diagram: per-day counts of this project's (non-deleted) tasks in
   * each status category, over the last `days` days. Reconstructed from each task's
   * `TaskActivity` STATUS_CHANGED log (mapped to a category via the project's - possibly
   * per-issue-type - workflow) rather than any new tracking field; see `cfd-report.util.ts`'s
   * `computeCfd` for the pure day-bucketing logic and its documented simplifications.
   */
  async cfdReport(id: string, days: number, actingUser: AuthenticatedUser): Promise<CfdPoint[]> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);

    const tasks = await this.taskModel
      .find({ project: project._id, deletedAt: null }, { issueType: 1, createdAt: 1 })
      .lean();
    if (tasks.length === 0) return [];

    const activities = await this.taskActivityModel
      .find({
        task: { $in: tasks.map((t) => t._id) },
        action: TaskActivityAction.STATUS_CHANGED,
      })
      .sort({ createdAt: 1 })
      .select('task to createdAt')
      .lean();

    const activitiesByTask = new Map<string, typeof activities>();
    for (const activity of activities) {
      const key = activity.task.toString();
      const forTask = activitiesByTask.get(key);
      if (forTask) forTask.push(activity);
      else activitiesByTask.set(key, [activity]);
    }

    const histories: CfdTaskHistory[] = tasks.map((task) => {
      const workflow = resolveWorkflow(project, task.issueType);
      const initialCategory = categoryOf(workflow, workflow.initialStatus) ?? StatusCategory.TODO;
      const events = [{ at: task.createdAt, category: initialCategory }];
      for (const activity of activitiesByTask.get(task._id.toString()) ?? []) {
        const category = activity.to ? categoryOf(workflow, activity.to) : undefined;
        // A status name that no longer resolves in the CURRENT workflow (e.g. since renamed or
        // removed by an Admin) is skipped rather than guessed at - the task simply keeps whatever
        // category its last resolvable event left it in, an honest simplification for a workflow
        // that has changed shape since the activity was recorded.
        if (category) events.push({ at: activity.createdAt, category });
      }
      return { createdAt: task.createdAt, events };
    });

    return computeCfd(histories, days, new Date());
  }

  /**
   * Module 9's Control Chart data: per-issue lead time (creation to completion) and cycle time
   * (first status change to completion) for every issue completed in the last `days` days, plus
   * the averages of each - see `cycle-time.util.ts`'s `computeCycleTime`.
   */
  async cycleTimeReport(id: string, days: number, actingUser: AuthenticatedUser) {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);

    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const tasks = await this.taskModel
      .find({
        project: project._id,
        deletedAt: null,
        statusCategory: StatusCategory.DONE,
        completedAt: { $ne: null, $gte: since },
      })
      .select('title issueKey createdAt completedAt')
      .lean();

    if (tasks.length === 0) {
      return { points: [], averageLeadTimeHours: null, averageCycleTimeHours: null };
    }

    const firstStatusChanges = await this.taskActivityModel
      .aggregate<{ _id: Types.ObjectId; firstAt: Date }>([
        {
          $match: {
            task: { $in: tasks.map((t) => t._id) },
            action: TaskActivityAction.STATUS_CHANGED,
          },
        },
        { $sort: { createdAt: 1 } },
        { $group: { _id: '$task', firstAt: { $first: '$createdAt' } } },
      ])
      .exec();
    const firstChangeByTask = new Map(firstStatusChanges.map((f) => [f._id.toString(), f.firstAt]));

    const points = tasks.map((task) => {
      const { leadTimeHours, cycleTimeHours } = computeCycleTime({
        createdAt: task.createdAt,
        completedAt: task.completedAt!,
        firstStatusChangeAt: firstChangeByTask.get(task._id.toString()) ?? null,
      });
      return {
        taskId: task._id.toString(),
        issueKey: task.issueKey,
        title: task.title,
        completedAt: task.completedAt,
        leadTimeHours: Math.round(leadTimeHours * 10) / 10,
        cycleTimeHours: Math.round(cycleTimeHours * 10) / 10,
      };
    });

    const average = (values: number[]) =>
      Math.round((values.reduce((sum, v) => sum + v, 0) / values.length) * 10) / 10;

    return {
      points,
      averageLeadTimeHours: average(points.map((p) => p.leadTimeHours)),
      averageCycleTimeHours: average(points.map((p) => p.cycleTimeHours)),
    };
  }

  /**
   * Module 10's deterministic "AI-assisted issue creation" (NOT an LLM call - see
   * `release-notes.util.ts`/`task-summary.util.ts` for this codebase's established "deterministic,
   * clearly-labeled-as-suggested" pattern): the most-frequent assignee and most-common labels for
   * this project's existing issues, optionally narrowed to one issue type, so a new-issue form can
   * offer them as a one-click suggestion rather than starting from nothing every time.
   */
  async suggestedTaskFields(
    id: string,
    issueType: string | undefined,
    actingUser: AuthenticatedUser,
  ) {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);

    const match: Record<string, unknown> = { project: project._id, deletedAt: null };
    if (issueType) match.issueType = issueType;

    const [assigneeRows, labelRows] = await Promise.all([
      this.taskModel.aggregate<{ _id: Types.ObjectId; count: number }>([
        { $match: { ...match, assignee: { $ne: null } } },
        { $group: { _id: '$assignee', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        // A handful of candidates, not just the top one - a New Task's Assignee picker only ever
        // offers active Developers (see UsersRepository.findAssignable), so the most-frequent
        // assignee overall could be a Manager/Admin (a legitimate assignee, just not one the form
        // can currently pre-select) - the loop below falls through to the next candidate rather
        // than suggesting a user the form has no way to actually apply.
        { $limit: 5 },
      ]),
      this.taskModel.aggregate<{ _id: string; count: number }>([
        { $match: match },
        { $unwind: '$labels' },
        { $group: { _id: '$labels', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 5 },
      ]),
    ]);

    let suggestedAssigneeId: string | null = null;
    if (assigneeRows.length > 0) {
      const candidates = await this.usersRepository.findByIds(
        assigneeRows.map((r) => r._id.toString()),
        requireOrgId(actingUser),
      );
      const candidateById = new Map(candidates.map((u) => [u.id, u]));
      const eligible = assigneeRows
        .map((r) => candidateById.get(r._id.toString()))
        .find((u) => u && u.role === Role.DEVELOPER && u.isActive);
      suggestedAssigneeId = eligible?.id ?? null;
    }

    return {
      suggestedAssigneeId,
      suggestedLabels: labelRows.map((r) => r._id),
    };
  }

  async statsForProject(id: string, actingUser: AuthenticatedUser) {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);

    const [facetResult] = await this.taskModel.aggregate([
      { $match: { project: project._id, deletedAt: null } },
      {
        $facet: {
          byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
          byPriority: [{ $group: { _id: '$priority', count: { $sum: 1 } } }],
          total: [{ $count: 'count' }],
          overdue: [
            {
              $match: {
                dueDate: { $lt: new Date() },
                statusCategory: { $ne: StatusCategory.DONE },
              },
            },
            { $count: 'count' },
          ],
          done: [{ $match: { statusCategory: StatusCategory.DONE } }, { $count: 'count' }],
        },
      },
    ]);

    const totalTasks = facetResult.total[0]?.count ?? 0;
    const doneCount = facetResult.done[0]?.count ?? 0;
    const overdueCount = facetResult.overdue[0]?.count ?? 0;

    // Zero-filled from this project's actual workflow (custom, or the system default) - so a
    // project on the default workflow still always shows exactly its 4 familiar buckets, and a
    // custom-workflow project's real status names show up instead.
    const workflow = resolveWorkflow(project);
    const tasksByStatus = Object.fromEntries(
      workflow.statuses.map((s) => [
        s.name,
        facetResult.byStatus.find((b: { _id: string }) => b._id === s.name)?.count ?? 0,
      ]),
    );

    return {
      totalTasks,
      tasksByStatus,
      tasksByPriority: Object.fromEntries(
        (['P1', 'P2', 'P3'] as const).map((p) => [
          p,
          facetResult.byPriority.find((b: { _id: string }) => b._id === p)?.count ?? 0,
        ]),
      ),
      overdueCount,
      completionRate: totalTasks > 0 ? Math.round((doneCount / totalTasks) * 100) : 0,
    };
  }

  /** Public wrapper for cross-module use (Tasks/Comments scoping tasks by accessible projects). */
  /** `includeArchived` defaults to true: this scopes task lists/search/boards, and an archived
   * project's tasks must stay viewable. Only org-wide aggregates (the dashboard) opt out. */
  async getAccessibleProjectIds(
    actingUser: AuthenticatedUser,
    { includeArchived = true }: { includeArchived?: boolean } = {},
  ): Promise<string[]> {
    const scope = this.buildScopeFilter(actingUser);
    const projects = await this.projectsRepository.paginate(
      {
        page: 1,
        limit: 10_000,
        sortBy: 'createdAt',
        sortOrder: 'desc',
        archived: includeArchived ? 'all' : 'false',
      } as ListProjectsDto,
      scope,
    );
    return projects.data.map((p) => p.id);
  }

  async getActiveProjectOrThrow(id: string): Promise<ProjectDocument> {
    return this.getActiveOrThrow(id);
  }

  /** Module 8 gap-closure: `getActiveProjectOrThrow` for WRITE paths - also refuses an archived
   * (read-only) project. */
  async getWritableProjectOrThrow(id: string): Promise<ProjectDocument> {
    const project = await this.getActiveOrThrow(id);
    this.assertProjectWritable(project);
    return project;
  }

  /** Same guard for write paths that only hold a task id (comments, attachments, links). */
  async assertTaskProjectWritable(taskId: string): Promise<void> {
    const task = await this.taskModel.findById(taskId).select('project').exec();
    if (task) await this.assertProjectIdWritable(extractId(task.project));
  }

  /** Same guard by id, for write paths that only hold a task's project id. */
  async assertProjectIdWritable(projectId: string): Promise<void> {
    const project = await this.projectsRepository.findRawById(projectId);
    if (project) this.assertProjectWritable(project);
  }

  /** Module 8 gap-closure: archive (hide + make read-only). Nothing is cascaded, unlike delete. */
  async archive(id: string, actingUser: AuthenticatedUser): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    if (project.archivedAt) return this.toResponse(project);
    const updated = await this.projectsRepository.updateById(id, { archivedAt: new Date() });
    await this.projectsRepository.logActivity(id, actingUser.id, ProjectActivityAction.ARCHIVED);
    await this.invalidateDashboardCache();
    return this.toResponse(updated!);
  }

  async unarchive(id: string, actingUser: AuthenticatedUser): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    if (!project.archivedAt) return this.toResponse(project);
    const updated = await this.projectsRepository.updateById(id, { archivedAt: null });
    await this.projectsRepository.logActivity(id, actingUser.id, ProjectActivityAction.RESTORED);
    await this.invalidateDashboardCache();
    return this.toResponse(updated!);
  }

  /**
   * Returns the project's issue-key prefix (e.g. "SUP"), assigning one on first use rather than
   * backfilling every existing project - a project nobody has created a hierarchy-aware issue on
   * yet is completely untouched. Derives a default from the name, deduping against the org's
   * other keys, when the project doesn't already have one.
   */
  async getOrAssignKey(project: ProjectDocument): Promise<string> {
    if (project.key) return project.key;

    const organizationId = extractId(project.organizationId);
    const base =
      project.name
        .replace(/[^A-Za-z]/g, '')
        .toUpperCase()
        .slice(0, 4) || 'PRJ';
    let candidate = base;
    let suffix = 2;
    while (await this.projectsRepository.keyExistsInOrg(organizationId, candidate, project.id)) {
      candidate = `${base}${suffix}`;
      suffix += 1;
    }

    await this.projectsRepository.updateById(project.id, { key: candidate });
    return candidate;
  }

  /** Atomic per-project issue-number sequence, for building issue keys like "SUP-101". */
  async nextIssueNumber(projectId: string): Promise<number> {
    return this.projectsRepository.incrementIssueSeq(projectId);
  }

  /**
   * The project's effective workflow - its own custom one, or the system default. When
   * `issueType` is given, returns that type's override if configured, else the same project-wide
   * fallback. Omitting `issueType` (every call site that existed before per-issue-type workflows)
   * is byte-identical to before this feature existed.
   */
  async getWorkflow(
    id: string,
    actingUser: AuthenticatedUser,
    issueType?: string,
  ): Promise<Workflow> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);
    return resolveWorkflow(project, issueType);
  }

  async updateWorkflow(
    id: string,
    dto: PutWorkflowDto,
    actingUser: AuthenticatedUser,
    issueType?: string,
  ): Promise<Workflow> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const workflow: Workflow = {
      statuses: dto.statuses,
      transitions: toWorkflowTransitions(dto.transitions),
      initialStatus: dto.initialStatus,
    };
    this.assertValidWorkflow(workflow);
    await this.assertNoOrphanedTaskStatuses(
      project,
      workflow.statuses.map((s) => s.name),
      issueType,
    );

    if (issueType) {
      const workflowsByType = project.workflowsByType.filter((w) => w.issueType !== issueType);
      workflowsByType.push({ issueType, workflow });
      await this.projectsRepository.updateById(id, { workflowsByType });
    } else {
      await this.projectsRepository.updateById(id, { workflow });
    }
    await this.invalidateDashboardCache();
    return workflow;
  }

  /**
   * Reverts a project (or, with `issueType`, just that one issue type) to its fallback workflow -
   * the system default for the project-wide case, or the project's own workflow (custom or
   * default) for a per-type reset. Omitting `issueType` is byte-identical to before this feature.
   */
  async resetWorkflow(
    id: string,
    actingUser: AuthenticatedUser,
    issueType?: string,
  ): Promise<Workflow> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    if (issueType) {
      const hasOverride = project.workflowsByType.some((w) => w.issueType === issueType);
      const fallback = resolveWorkflow(project);
      if (!hasOverride) return fallback;

      await this.assertNoOrphanedTaskStatuses(
        project,
        fallback.statuses.map((s) => s.name),
        issueType,
      );
      const workflowsByType = project.workflowsByType.filter((w) => w.issueType !== issueType);
      await this.projectsRepository.updateById(id, { workflowsByType });
      await this.invalidateDashboardCache();
      return fallback;
    }

    if (!project.workflow) return DEFAULT_WORKFLOW;

    await this.assertNoOrphanedTaskStatuses(
      project,
      DEFAULT_WORKFLOW.statuses.map((s) => s.name),
    );

    await this.projectsRepository.updateById(id, { workflow: null });
    await this.invalidateDashboardCache();
    return DEFAULT_WORKFLOW;
  }

  /** Distinct labels already in use on this project's active tasks - for autocomplete, not a
   * registry (labels stay pure free text; there is no "list of allowed labels"). */
  async listLabels(id: string, actingUser: AuthenticatedUser): Promise<string[]> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);
    return this.taskModel.distinct('labels', { project: project._id, deletedAt: null });
  }

  async updateComponents(
    id: string,
    dto: PutComponentsDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const names = dto.names.map((n) => n.trim());
    if (new Set(names).size !== names.length) {
      throw new BadRequestException('Component names must be unique');
    }

    const orphaned: string[] = await this.taskModel.distinct('components', {
      project: project._id,
      deletedAt: null,
      components: { $nin: names },
    });
    if (orphaned.length > 0) {
      throw new ConflictException(
        `Cannot remove component(s) still in use by active tasks: ${orphaned.join(', ')}. Move those tasks to a different component first.`,
      );
    }

    // A name dropped from the list also loses its lead - a rename (remove old + add new in the
    // same call) is indistinguishable from a removal at this API shape, so its lead is honestly
    // dropped too rather than silently reattached to a same-named-by-coincidence new component.
    const componentLeads = project.componentLeads.filter((c) => names.includes(c.name));

    const updated = await this.projectsRepository.updateById(id, {
      components: names,
      componentLeads,
    });
    return this.toResponse(updated!);
  }

  /** Module 6 gap-closure: assigns (or clears, with `leadUserId: null`) one component's lead -
   * kept separate from updateComponents() above so setting a lead never risks the "still in use"
   * removal guard that full-replacing the component list carries. */
  async updateComponentLead(
    id: string,
    dto: PatchComponentLeadDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    if (!project.components.includes(dto.name)) {
      throw new BadRequestException(`"${dto.name}" is not a component on this project`);
    }
    if (dto.leadUserId && !this.isProjectMember(project, dto.leadUserId)) {
      throw new BadRequestException('leadUserId must be a member of this project');
    }

    const componentLeads: ComponentLead[] = project.componentLeads.filter(
      (c) => c.name !== dto.name,
    );
    if (dto.leadUserId) {
      componentLeads.push({ name: dto.name, leadUserId: new Types.ObjectId(dto.leadUserId) });
    }

    const updated = await this.projectsRepository.updateById(id, { componentLeads });
    return this.toResponse(updated!);
  }

  /** Module 6 gap-closure: replaces the project's whole default-approver grant (see
   * DefaultApprovers' own doc comment on project.schema.ts) - full-replace semantics, same as
   * updateComponents()/updateWorkflow(), not a per-field merge. */
  async updateDefaultApprovers(
    id: string,
    dto: PatchDefaultApproversDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const defaultApprovers: DefaultApprovers = {
      allowedRoles: dto.allowedRoles ?? [],
      allowedUserIds: (dto.allowedUserIds ?? []).map((i) => new Types.ObjectId(i)),
      allowedTeamIds: (dto.allowedTeamIds ?? []).map((i) => new Types.ObjectId(i)),
      allowedProjectRoleIds: (dto.allowedProjectRoleIds ?? []).map((i) => new Types.ObjectId(i)),
    };

    const updated = await this.projectsRepository.updateById(id, { defaultApprovers });
    return this.toResponse(updated!);
  }

  /**
   * Sets/replaces this project's issue types. Epic and Sub-task are structurally fixed (exactly
   * one of each, always named "Epic"/"Sub-task") since the rest of the app - hierarchy validation,
   * epic-linking, sub-task creation - depends on those two exact names; only the Standard level is
   * the BRD's "extensible" one, freely added/renamed/removed here.
   */
  async updateIssueTypes(
    id: string,
    dto: PutIssueTypesDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const types = dto.issueTypes;
    const names = types.map((t) => t.name.trim());
    if (new Set(names).size !== names.length) {
      throw new BadRequestException('Issue type names must be unique');
    }

    const epicRows = types.filter((t) => t.level === IssueTypeLevel.EPIC);
    const subtaskRows = types.filter((t) => t.level === IssueTypeLevel.SUBTASK);
    const standardRows = types.filter((t) => t.level === IssueTypeLevel.STANDARD);
    if (epicRows.length !== 1 || epicRows[0]!.name.trim() !== IssueType.EPIC) {
      throw new BadRequestException(`There must be exactly one Epic-level type, named "Epic"`);
    }
    if (subtaskRows.length !== 1 || subtaskRows[0]!.name.trim() !== IssueType.SUBTASK) {
      throw new BadRequestException(
        `There must be exactly one Sub-task-level type, named "Sub-task"`,
      );
    }
    if (standardRows.length === 0) {
      throw new BadRequestException('There must be at least one Standard-level issue type');
    }

    const orphaned: string[] = await this.taskModel.distinct('issueType', {
      project: project._id,
      deletedAt: null,
      issueType: { $nin: names },
    });
    if (orphaned.length > 0) {
      throw new ConflictException(
        `Cannot remove issue type(s) still in use by active tasks: ${orphaned.join(', ')}. Move those tasks to a different issue type first.`,
      );
    }

    const updated = await this.projectsRepository.updateById(id, {
      issueTypes: types.map((t) => ({ ...t, name: t.name.trim() })),
    });
    return this.toResponse(updated!);
  }

  async updateCustomFields(
    id: string,
    dto: PutCustomFieldsDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const existingById = new Map(project.customFields.map((f) => [f.id, f]));
    const definitions: CustomFieldDefinition[] = dto.fields.map((f) => {
      const existing = f.id ? existingById.get(f.id) : undefined;
      if (f.id && !existing) {
        throw new BadRequestException(`Custom field "${f.id}" does not exist on this project`);
      }
      if (existing && existing.type !== f.type) {
        throw new BadRequestException(
          `Cannot change "${existing.name}"'s type after creation - remove and recreate it instead`,
        );
      }
      return {
        id: f.id ?? new Types.ObjectId().toString(),
        name: f.name.trim(),
        type: f.type,
        required: f.required,
        options: f.options ?? null,
      };
    });

    const names = definitions.map((f) => f.name);
    if (new Set(names).size !== names.length) {
      throw new BadRequestException('Custom field names must be unique');
    }

    const keptIds = new Set(definitions.map((f) => f.id));
    const removedIds = project.customFields.map((f) => f.id).filter((fid) => !keptIds.has(fid));
    if (removedIds.length > 0) {
      const inUseCount = await this.taskModel.countDocuments({
        project: project._id,
        deletedAt: null,
        $or: removedIds.map((fid) => ({
          [`customFieldValues.${fid}`]: { $exists: true, $ne: null },
        })),
      });
      if (inUseCount > 0) {
        throw new ConflictException(
          'Cannot remove a custom field still holding a value on an active task. Clear those values first.',
        );
      }
    }

    // Drop any now-removed field ids from per-issue-type overrides too, so a later override GET
    // never reflects a field id that no longer exists on the project.
    const customFieldOverridesByType = project.customFieldOverridesByType.map((o) => ({
      issueType: o.issueType,
      hiddenFieldIds: o.hiddenFieldIds.filter((fid) => keptIds.has(fid)),
      requiredFieldIds: o.requiredFieldIds.filter((fid) => keptIds.has(fid)),
      optionalFieldIds: o.optionalFieldIds.filter((fid) => keptIds.has(fid)),
    }));

    const updated = await this.projectsRepository.updateById(id, {
      customFields: definitions,
      customFieldOverridesByType,
    });
    return this.toResponse(updated!);
  }

  /**
   * The effective custom fields for a project, optionally scoped to one issue type (Custom
   * Fields v2's per-issue-type hidden/required overrides). Omitting `issueType` returns
   * `project.customFields` untouched - byte-identical to before this feature existed.
   */
  async getEffectiveCustomFields(
    id: string,
    actingUser: AuthenticatedUser,
    issueType?: string,
  ): Promise<CustomFieldDefinition[]> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);
    return resolveCustomFields(project, issueType);
  }

  /** One issue type's custom field override - empty lists if none has been configured. */
  async getCustomFieldOverride(
    id: string,
    actingUser: AuthenticatedUser,
    issueType: string,
  ): Promise<CustomFieldOverrideByType> {
    this.assertIssueTypeGiven(issueType);
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);
    const existing = project.customFieldOverridesByType.find((o) => o.issueType === issueType);
    return (
      existing ?? { issueType, hiddenFieldIds: [], requiredFieldIds: [], optionalFieldIds: [] }
    );
  }

  async updateCustomFieldOverride(
    id: string,
    dto: PutCustomFieldOverrideDto,
    actingUser: AuthenticatedUser,
    issueType: string,
  ): Promise<CustomFieldOverrideByType> {
    this.assertIssueTypeGiven(issueType);
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const override: CustomFieldOverrideByType = {
      issueType,
      hiddenFieldIds: dto.hiddenFieldIds ?? [],
      requiredFieldIds: dto.requiredFieldIds ?? [],
      optionalFieldIds: dto.optionalFieldIds ?? [],
    };
    assertValidCustomFieldOverride(project.customFields, override);

    const customFieldOverridesByType = project.customFieldOverridesByType.filter(
      (o) => o.issueType !== issueType,
    );
    customFieldOverridesByType.push(override);
    await this.projectsRepository.updateById(id, { customFieldOverridesByType });
    return override;
  }

  /** Removes one issue type's override, reverting that type to the project-wide custom fields. */
  async resetCustomFieldOverride(
    id: string,
    actingUser: AuthenticatedUser,
    issueType: string,
  ): Promise<CustomFieldOverrideByType> {
    this.assertIssueTypeGiven(issueType);
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const customFieldOverridesByType = project.customFieldOverridesByType.filter(
      (o) => o.issueType !== issueType,
    );
    await this.projectsRepository.updateById(id, { customFieldOverridesByType });
    return { issueType, hiddenFieldIds: [], requiredFieldIds: [], optionalFieldIds: [] };
  }

  private assertIssueTypeGiven(issueType: string): void {
    if (!issueType) {
      throw new BadRequestException('issueType query parameter is required');
    }
  }

  async updateAutomationRules(
    id: string,
    dto: PutAutomationRulesDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const existingById = new Map(project.automationRules.map((r) => [r.id, r]));
    const rules: AutomationRule[] = dto.rules.map((r) => {
      if (r.id && !existingById.has(r.id)) {
        throw new BadRequestException(`Automation rule "${r.id}" does not exist on this project`);
      }
      this.assertValidAutomationRule(r, project);
      return {
        id: r.id ?? new Types.ObjectId().toString(),
        name: r.name.trim(),
        enabled: r.enabled,
        trigger: {
          type: r.trigger.type,
          toStatus: r.trigger.toStatus ?? null,
          fromStatus: r.trigger.fromStatus ?? null,
          afterHours: r.trigger.afterHours ?? null,
          // Module 12 gap-closure: only kept for the trigger type they scope.
          approvalOutcome:
            r.trigger.type === AutomationTriggerType.APPROVAL_DECIDED
              ? (r.trigger.approvalOutcome ?? null)
              : null,
          toPriority:
            r.trigger.type === AutomationTriggerType.PRIORITY_CHANGED
              ? (r.trigger.toPriority ?? null)
              : null,
        },
        conditions: r.conditions.map((c) => ({ field: c.field, value: c.value.trim() })),
        actions: r.actions.map((a) => ({ type: a.type, value: a.value.trim() })),
      };
    });

    const names = rules.map((r) => r.name);
    if (new Set(names).size !== names.length) {
      throw new BadRequestException('Automation rule names must be unique');
    }

    const updated = await this.projectsRepository.updateById(id, { automationRules: rules });
    return this.toResponse(updated!);
  }

  /** Replaces the project's whole Notification Scheme (additive on top of the existing hardcoded
   * assignee-targeted notifications - see notification-scheme.schema.ts). Admin/owning-Manager
   * only, same as automation rules and permission-scheme assignment - this is whole-project
   * configuration, not a per-member-grantable capability. */
  async updateNotificationScheme(
    id: string,
    dto: PutNotificationSchemeDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const rules: NotificationSchemeRule[] = dto.rules.map((r) => ({
      event: r.event,
      notifyRoles: r.notifyRoles,
      channels: r.channels,
    }));
    assertValidNotificationScheme(rules);

    const updated = await this.projectsRepository.updateById(id, { notificationScheme: rules });
    return this.toResponse(updated!);
  }

  /** The project's effective SLA resolution-time targets - its own custom policy, or the system
   * default (Search/Dashboards v2). Not embedded in the project response, same as workflow/
   * custom-field overrides - fetched via this dedicated, view-only endpoint. */
  async getSlaPolicy(id: string, actingUser: AuthenticatedUser): Promise<SlaPolicyEntry[]> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanView(project, actingUser);
    return resolveSlaPolicy(project);
  }

  async updateSlaPolicy(
    id: string,
    dto: PutSlaPolicyDto,
    actingUser: AuthenticatedUser,
  ): Promise<SlaPolicyEntry[]> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManage(project, actingUser);
    this.assertProjectWritable(project);

    const entries: SlaPolicyEntry[] = dto.entries.map((e) => ({
      priority: e.priority,
      resolutionHours: e.resolutionHours,
    }));
    const priorities = entries.map((e) => e.priority);
    if (new Set(priorities).size !== priorities.length) {
      throw new BadRequestException('Each priority may only appear once in an SLA policy');
    }

    // An empty list is a valid, deliberate reset to the system default (resolveSlaPolicy treats
    // "no entries" as "use the default"), not an error.
    await this.projectsRepository.updateById(id, { slaPolicy: entries });
    return entries.length > 0 ? entries : resolveSlaPolicy({ slaPolicy: [] });
  }

  /** Assign (or, with `null`, unassign) a reusable PermissionScheme to this project. Unassigning
   * falls back to the legacy per-member permission flags - never a dead end. */
  async assignPermissionScheme(
    id: string,
    dto: PatchPermissionSchemeDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManageStrict(project, actingUser);
    this.assertProjectWritable(project);

    if (dto.permissionSchemeId) {
      const scheme = await this.permissionSchemesService.findByIdOrNull(dto.permissionSchemeId);
      if (!scheme || extractId(scheme.organizationId) !== requireOrgId(actingUser)) {
        throw new BadRequestException('Permission scheme not found in this organization');
      }
    }

    const updated = await this.projectsRepository.updateById(id, {
      permissionSchemeId: dto.permissionSchemeId
        ? new Types.ObjectId(dto.permissionSchemeId)
        : null,
    });
    return this.toResponse(updated!);
  }

  /** Every check runs synchronously against the already-loaded project - no extra queries. */
  private assertValidAutomationRule(dto: AutomationRuleDto, project: ProjectDocument): void {
    const statusNames = resolveWorkflow(project).statuses.map((s) => s.name);

    if (dto.trigger.type === AutomationTriggerType.STATUS_CHANGED) {
      if (!dto.trigger.toStatus || !statusNames.includes(dto.trigger.toStatus)) {
        throw new BadRequestException(
          `"${dto.trigger.toStatus}" is not a status in this project's workflow`,
        );
      }
      if (dto.trigger.fromStatus && !statusNames.includes(dto.trigger.fromStatus)) {
        throw new BadRequestException(
          `"${dto.trigger.fromStatus}" is not a status in this project's workflow`,
        );
      }
    }

    for (const condition of dto.conditions) {
      if (
        condition.field === AutomationConditionField.ISSUE_TYPE &&
        !resolveIssueTypes(project).some((t) => t.name === condition.value)
      ) {
        throw new BadRequestException(`"${condition.value}" is not a valid issue type`);
      }
      if (
        condition.field === AutomationConditionField.PRIORITY &&
        !Object.values(TaskPriority).includes(condition.value as TaskPriority)
      ) {
        throw new BadRequestException(`"${condition.value}" is not a valid priority`);
      }
      if (
        condition.field === AutomationConditionField.COMPONENT &&
        !project.components.includes(condition.value)
      ) {
        throw new BadRequestException(`"${condition.value}" is not a component on this project`);
      }
    }

    const memberIds = new Set([
      extractId(project.owner),
      ...project.members.map((m) => extractId(m.user)),
    ]);
    for (const action of dto.actions) {
      if (action.type === AutomationActionType.SET_STATUS && !statusNames.includes(action.value)) {
        throw new BadRequestException(
          `"${action.value}" is not a status in this project's workflow`,
        );
      }
      if (
        action.type === AutomationActionType.SET_PRIORITY &&
        !Object.values(TaskPriority).includes(action.value as TaskPriority)
      ) {
        throw new BadRequestException(`"${action.value}" is not a valid priority`);
      }
      if (action.type === AutomationActionType.SET_ASSIGNEE && !memberIds.has(action.value)) {
        throw new BadRequestException(`"${action.value}" is not a member of this project`);
      }
      if (
        action.type === AutomationActionType.NOTIFY_ROLE &&
        !ORG_ROLES.includes(action.value as OrgRole)
      ) {
        throw new BadRequestException(`"${action.value}" is not a valid role`);
      }
      if (action.type === AutomationActionType.WEBHOOK && !/^https?:\/\/.+/.test(action.value)) {
        throw new BadRequestException('Webhook value must be a valid http(s) URL');
      }
    }
  }

  private assertValidWorkflow(workflow: Workflow): void {
    assertValidWorkflowShape(workflow);
  }

  /**
   * Rejects a workflow change that would drop a status name still held by an active task in this
   * project - forces cleanup instead of silently orphaning tasks in an undefined status.
   */
  private async assertNoOrphanedTaskStatuses(
    project: ProjectDocument,
    validNames: string[],
    issueType?: string,
  ): Promise<void> {
    const orphaned: string[] = await this.taskModel.distinct('status', {
      project: project._id,
      deletedAt: null,
      status: { $nin: validNames },
      ...(issueType ? { issueType } : {}),
    });
    if (orphaned.length > 0) {
      throw new ConflictException(
        `Cannot remove status(es) still in use by active tasks: ${orphaned.join(', ')}. Move those tasks to a different status first.`,
      );
    }
  }

  assertUserCanView(project: ProjectDocument, actingUser: AuthenticatedUser): void {
    this.assertCanView(project, actingUser);
  }

  assertUserCanManage(project: ProjectDocument, actingUser: AuthenticatedUser): void {
    this.assertCanManage(project, actingUser);
  }

  /**
   * Module 8 gap-closure: an archived project is read-only - every write path into a project (or
   * its tasks/sprints/releases/...) calls this right after loading the project. Reads never do,
   * so an archived project stays fully viewable. Restore first to edit again.
   */
  assertProjectWritable(project: Pick<ProjectDocument, 'archivedAt'>): void {
    if (project.archivedAt) {
      throw new ConflictException(
        'This project is archived and read-only - restore it to make changes',
      );
    }
  }

  /**
   * Same as assertUserCanManage, PLUS a third success path: a project member who was explicitly
   * granted this specific capability on this specific project (see setMemberPermissions). The
   * same-org-Admin/owning-Manager checks run first and are completely unchanged - this can only
   * ever add a way to pass, never remove one, and a member with no grant hits the exact same
   * ForbiddenException as before this feature existed.
   *
   * When the project has a PermissionScheme assigned, the scheme is authoritative for this
   * capability instead of the legacy per-member flag - every existing project has no scheme
   * (`permissionSchemeId` is null) and so is completely unaffected; a scheme only ever applies to
   * a project that explicitly opted into one via assignPermissionScheme().
   */
  async assertUserCanManageOrGranted(
    project: ProjectDocument,
    actingUser: AuthenticatedUser,
    capability: GrantableCapability,
  ): Promise<void> {
    if (this.isManager(project, actingUser)) return;
    if (
      capability === 'canManageSprints' &&
      this.memberHasCapability(project, actingUser, 'canManageProject')
    ) {
      return;
    }
    if (project.permissionSchemeId) {
      if (await this.hasSchemeGrant(project, actingUser, this.schemeActionFor(capability))) return;
      throw new ForbiddenException('You do not have permission to manage this project');
    }
    if (this.memberHasCapability(project, actingUser, capability)) return;
    throw new ForbiddenException('You do not have permission to manage this project');
  }

  /** Maps a legacy per-member flag onto its closest BRD PermissionScheme action - a naming
   * alignment, not a behavior change: today's flag already gates exactly this call site. */
  private schemeActionFor(capability: GrantableCapability): SchemeAction {
    switch (capability) {
      case 'canCreateTask':
        return SchemeAction.CREATE_ISSUE;
      case 'canDeleteTask':
        return SchemeAction.DELETE;
      case 'canManageSprints':
        return SchemeAction.MANAGE_SPRINT;
      case 'canChangeAnyTaskStatus':
        return SchemeAction.TRANSITION;
      case 'canEditAnyTask':
      default:
        return SchemeAction.EDIT_CUSTOM_FIELDS;
    }
  }

  /** Same shape as assertUserCanManageOrGranted, but for actions with no legacy per-member flag
   * (e.g. reassigning a task) - a project with no scheme assigned behaves exactly like
   * assertUserCanManage (Admin/owning-Manager only), unchanged from before this feature existed. */
  async assertUserCanAssignOrGranted(
    project: ProjectDocument,
    actingUser: AuthenticatedUser,
  ): Promise<void> {
    if (this.isManager(project, actingUser)) return;
    if (project.permissionSchemeId) {
      if (await this.hasSchemeGrant(project, actingUser, SchemeAction.ASSIGN)) return;
    }
    throw new ForbiddenException('You do not have permission to manage this project');
  }

  /** Whether the project's assigned scheme (if any) grants `actingUser` this action - false, with
   * no throw, when no scheme is assigned or the scheme id no longer resolves to a real document. */
  async hasSchemeGrant(
    project: ProjectDocument,
    actingUser: AuthenticatedUser,
    action: SchemeAction,
  ): Promise<boolean> {
    if (!project.permissionSchemeId) return false;
    const scheme = await this.permissionSchemesService.findByIdOrNull(
      extractId(project.permissionSchemeId),
    );
    if (!scheme) return false;
    const ctx = await this.resolveGranteeContext(project, actingUser);
    return schemeGrants(scheme, action, ctx);
  }

  /**
   * Module 6: everything a Permission/Security Scheme grant might be scoped to for `actingUser` on
   * this specific project - their global role (always), their current Team memberships (org-wide),
   * and the org-wide Project Roles they fill *on this project* (resolved from `roleAssignments`,
   * which is why this needs the project, not just the user). Exposed publicly so TasksService can
   * reuse the exact same resolution for Security Scheme level checks, rather than duplicating it.
   */
  async resolveGranteeContext(
    project: ProjectDocument,
    actingUser: AuthenticatedUser,
  ): Promise<GranteeContext> {
    const teamIds = await this.teamsService.findTeamIdsForUser(
      extractId(project.organizationId),
      actingUser.id,
    );
    const projectRoleIds = resolveUserProjectRoleIds(
      project.roleAssignments,
      actingUser.id,
      teamIds,
    );
    return { role: actingUser.role, userId: actingUser.id, teamIds, projectRoleIds };
  }

  /** Replaces (not merges) one Project Role's userIds/teamIds on this project - omitting a field
   * in the DTO leaves it unchanged. Gated by assertCanManage, same as every other project
   * configuration surface (workflow, custom fields, automation rules, ...). */
  async setRoleAssignment(
    id: string,
    projectRoleId: string,
    dto: SetRoleAssignmentDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManageStrict(project, actingUser);
    this.assertProjectWritable(project);

    const role = await this.projectRolesService.findByIdOrNull(projectRoleId);
    if (!role || extractId(role.organizationId) !== requireOrgId(actingUser)) {
      throw new BadRequestException('Project role not found in this organization');
    }

    if (dto.userIds?.length)
      await this.assertUsersExistInOrg(dto.userIds, requireOrgId(actingUser));
    if (dto.teamIds?.length) {
      const teamCount = await this.teamsService.countTeamsInOrg(
        dto.teamIds,
        requireOrgId(actingUser),
      );
      if (teamCount !== new Set(dto.teamIds).size) {
        throw new BadRequestException('One or more teamIds do not exist in this organization');
      }
    }

    const existing = project.roleAssignments.filter(
      (a) => extractId(a.projectRoleId) !== projectRoleId,
    );
    const current = project.roleAssignments.find(
      (a) => extractId(a.projectRoleId) === projectRoleId,
    );
    const next: ProjectRoleAssignment = {
      projectRoleId: new Types.ObjectId(projectRoleId),
      userIds: (dto.userIds ?? current?.userIds.map(extractId) ?? []).map(
        (userId) => new Types.ObjectId(userId),
      ),
      teamIds: (dto.teamIds ?? current?.teamIds.map(extractId) ?? []).map(
        (teamId) => new Types.ObjectId(teamId),
      ),
    };

    const updated = await this.projectsRepository.updateById(id, {
      roleAssignments: [...existing, next],
    });
    return this.toResponse(updated!);
  }

  /** Assign (or, with `null`, unassign) a reusable SecurityScheme to this project. Unassigning
   * means every issue on this project is viewable by any project member again, regardless of any
   * `securityLevel` left set on individual tasks - never a dead end. */
  async assignSecurityScheme(
    id: string,
    dto: PatchSecuritySchemeDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManageStrict(project, actingUser);
    this.assertProjectWritable(project);

    if (dto.securitySchemeId) {
      const scheme = await this.securitySchemesService.findByIdOrNull(dto.securitySchemeId);
      if (!scheme || extractId(scheme.organizationId) !== requireOrgId(actingUser)) {
        throw new BadRequestException('Security scheme not found in this organization');
      }
    }

    const updated = await this.projectsRepository.updateById(id, {
      securitySchemeId: dto.securitySchemeId ? new Types.ObjectId(dto.securitySchemeId) : null,
    });
    return this.toResponse(updated!);
  }

  async assignFieldPermissionScheme(
    id: string,
    dto: PatchFieldPermissionSchemeDto,
    actingUser: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    const project = await this.getActiveOrThrow(id);
    this.assertCanManageStrict(project, actingUser);
    this.assertProjectWritable(project);

    if (dto.fieldPermissionSchemeId) {
      const scheme = await this.fieldPermissionSchemesService.findByIdOrNull(
        dto.fieldPermissionSchemeId,
      );
      if (!scheme || extractId(scheme.organizationId) !== requireOrgId(actingUser)) {
        throw new BadRequestException('Field permission scheme not found in this organization');
      }
    }

    const updated = await this.projectsRepository.updateById(id, {
      fieldPermissionSchemeId: dto.fieldPermissionSchemeId
        ? new Types.ObjectId(dto.fieldPermissionSchemeId)
        : null,
    });
    return this.toResponse(updated!);
  }

  private async assertUsersExistInOrg(userIds: string[], organizationId: string): Promise<void> {
    const unique = [...new Set(userIds)];
    const users = await this.usersRepository.findByIds(unique, organizationId);
    if (users.length !== unique.length) {
      throw new BadRequestException('One or more users do not exist in this organization');
    }
  }

  /** Whether a project member (by user id) was explicitly granted a specific capability on this
   * project - false for a non-member, and false for any capability nobody ever granted them. */
  /** A project member's capability: their per-project grant, or their custom role's (QA,
   * DevOps, ...) - which applies in every project they are a member of, never outside one. */
  memberHasCapability(
    project: ProjectDocument,
    actingUser: Pick<AuthenticatedUser, 'id' | 'rolePermissions' | 'roleId'>,
    capability: GrantableCapability,
  ): boolean {
    const member = project.members.find((m) => extractId(m.user) === actingUser.id);
    if (!member) return false;
    if (resolveMemberPermissions(member)[capability] === true) return true;
    return this.rolePermissionsIn(project, actingUser)?.[capability] === true;
  }

  /** The acting user's role permissions in this project: the project's override for their role
   * if it has one, else the role's organization-wide defaults. */
  rolePermissionsIn(
    project: Pick<ProjectDocument, 'rolePermissionOverrides'>,
    actingUser: Pick<AuthenticatedUser, 'rolePermissions' | 'roleId'>,
  ): MemberPermissions | undefined {
    const override = actingUser.roleId
      ? (project.rolePermissionOverrides ?? []).find(
          (o) => extractId(o.roleId) === actingUser.roleId,
        )
      : undefined;
    return override ? resolveMemberPermissions(override) : actingUser.rolePermissions;
  }

  isProjectMember(project: ProjectDocument, userId: string): boolean {
    return this.projectsRepository.isMember(project, userId);
  }

  /** Used by TasksService to build a security-level exclusion filter for list/search endpoints -
   * every existing project (no scheme assigned) never appears here and needs no special handling. */
  findProjectsWithSecurityScheme(organizationId: string): Promise<ProjectDocument[]> {
    return this.projectsRepository.findWithSecurityScheme(organizationId);
  }

  /** Every project member (owner + members) whose global role matches - used by the automation
   * engine's NotifyRole post-function action. An empty result (nobody currently holds that role)
   * is a safe, silent no-op for the caller, not an error. */
  async membersWithRole(project: ProjectDocument, role: Role): Promise<UserDocument[]> {
    const memberIds = [extractId(project.owner), ...project.members.map((m) => extractId(m.user))];
    const users = await this.usersRepository.findByIds(
      memberIds,
      extractId(project.organizationId),
    );
    return users.filter((u) => u.role === role);
  }

  private buildScopeFilter(actingUser: AuthenticatedUser) {
    const organizationId = new Types.ObjectId(requireOrgId(actingUser));
    if (actingUser.role === Role.ADMIN) return { organizationId };
    if (actingUser.role === Role.MANAGER) {
      return {
        organizationId,
        $or: [
          { owner: new Types.ObjectId(actingUser.id) },
          { 'members.user': new Types.ObjectId(actingUser.id) },
        ],
      };
    }
    return { organizationId, 'members.user': new Types.ObjectId(actingUser.id) };
  }

  private assertCanView(project: ProjectDocument, actingUser: AuthenticatedUser): void {
    if (this.isSameOrgAdmin(project, actingUser)) return;
    if (this.projectsRepository.isMember(project, actingUser.id)) return;
    throw new ForbiddenException('You do not have access to this project');
  }

  /** Same-org Admin, the owning Manager, or a member whose role (or per-project grant) has
   * "Manage project" in this project. */
  private assertCanManage(project: ProjectDocument, actingUser: AuthenticatedUser): void {
    if (this.isManager(project, actingUser)) return;
    if (this.memberHasCapability(project, actingUser, 'canManageProject')) return;
    throw new ForbiddenException('You do not have permission to manage this project');
  }

  /** Admin / owning Manager only - deleting the project, scheme and project-role assignments.
   * "Manage project" never reaches these. */
  private assertCanManageStrict(project: ProjectDocument, actingUser: AuthenticatedUser): void {
    if (this.isManager(project, actingUser)) return;
    throw new ForbiddenException('Only an Admin or the project owner can do this');
  }

  /** Same-org Admin, or the project's owning Manager - the authority level that has always been
   * required to manage a project, unaffected by the per-member grants added alongside it. */
  private isManager(project: ProjectDocument, actingUser: AuthenticatedUser): boolean {
    if (this.isSameOrgAdmin(project, actingUser)) return true;
    const ownerId = extractId(project.owner);
    return actingUser.role === Role.MANAGER && ownerId === actingUser.id;
  }

  /** An Admin bypasses ownership/membership checks, but only within their own organization. */
  private isSameOrgAdmin(project: ProjectDocument, actingUser: AuthenticatedUser): boolean {
    return (
      actingUser.role === Role.ADMIN &&
      extractId(project.organizationId) === requireOrgId(actingUser)
    );
  }

  private async assertActiveMemberCandidates(
    userIds: string[],
    organizationId: string,
  ): Promise<void> {
    const users = await this.usersRepository.findByIds(userIds, organizationId);
    if (users.length !== userIds.length) {
      throw new BadRequestException('One or more member ids do not exist');
    }
    const invalid = users.filter(
      (u) => !PROJECT_MEMBER_ROLES.includes(u.role as ProjectMemberRole) || !u.isActive,
    );
    if (invalid.length > 0) {
      throw new BadRequestException('Members must be active Developers or Managers');
    }
  }

  private async getActiveOrThrow(id: string): Promise<ProjectDocument> {
    const project = await this.projectsRepository.findByIdActive(id);
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }

  private async invalidateDashboardCache(): Promise<void> {
    await this.cacheService.delByPattern(dashboardCachePattern());
  }

  private async toResponse(project: ProjectDocument): Promise<ProjectResponse> {
    const owner = project.owner as unknown as UserDocument;
    const ownerJson = typeof owner.toJSON === 'function' ? owner.toJSON() : owner;

    const members: ProjectMemberResponse[] = [
      { user: ownerJson, role: 'owner', joinedAt: project.createdAt, permissions: null },
      ...project.members.map((m) => {
        const userDoc = m.user as unknown as UserDocument;
        const userJson = typeof userDoc.toJSON === 'function' ? userDoc.toJSON() : userDoc;
        return {
          user: userJson,
          role: 'member' as const,
          joinedAt: m.joinedAt,
          permissions: resolveMemberPermissions(m),
        };
      }),
    ];

    const taskCount = await this.taskModel.countDocuments({
      project: project._id,
      deletedAt: null,
    });

    return {
      id: project.id,
      name: project.name,
      description: project.description,
      status: project.status,
      owner: ownerJson,
      members,
      startDate: project.startDate,
      dueDate: project.dueDate,
      taskCount,
      key: project.key,
      components: project.components,
      componentLeads: project.componentLeads.map((c) => ({
        name: c.name,
        leadUserId: c.leadUserId ? extractId(c.leadUserId) : null,
      })),
      customFields: project.customFields,
      automationRules: project.automationRules,
      issueTypes: resolveIssueTypes(project),
      permissionSchemeId: project.permissionSchemeId ? extractId(project.permissionSchemeId) : null,
      notificationScheme: project.notificationScheme,
      boardType: project.boardType,
      rolePermissionOverrides: (project.rolePermissionOverrides ?? []).map((o) => ({
        roleId: extractId(o.roleId),
        permissions: resolveMemberPermissions(o),
      })),
      roleAssignments: project.roleAssignments.map((a) => ({
        projectRoleId: extractId(a.projectRoleId),
        userIds: a.userIds.map(extractId),
        teamIds: a.teamIds.map(extractId),
      })),
      defaultApprovers: project.defaultApprovers
        ? {
            allowedRoles: project.defaultApprovers.allowedRoles,
            allowedUserIds: project.defaultApprovers.allowedUserIds.map(extractId),
            allowedTeamIds: project.defaultApprovers.allowedTeamIds.map(extractId),
            allowedProjectRoleIds: project.defaultApprovers.allowedProjectRoleIds.map(extractId),
          }
        : null,
      securitySchemeId: project.securitySchemeId ? extractId(project.securitySchemeId) : null,
      fieldPermissionSchemeId: project.fieldPermissionSchemeId
        ? extractId(project.fieldPermissionSchemeId)
        : null,
      categoryId: project.categoryId ? extractId(project.categoryId) : null,
      isTemplate: project.isTemplate ?? false,
      archivedAt: project.archivedAt ?? null,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    };
  }

  /**
   * Module 8 gap-closure: the configuration a new project inherits from a template. Copied as-is
   * rather than re-run through each settings setter: the source is an already-validated project
   * in the same org, and the target is brand new with no tasks, so none of those setters'
   * task-dependent guards (orphaned statuses, in-use fields) can apply. People-specific config
   * (role assignments, component leads, default approvers) is deliberately NOT copied - a new
   * project's team is its own decision. The caller must be able to view the template.
   */
  private async loadTemplateConfig(
    templateProjectId: string,
    organizationId: string,
    actingUser: AuthenticatedUser,
  ): Promise<Partial<Project>> {
    const source = await this.projectsRepository.findByIdActive(templateProjectId);
    if (!source || extractId(source.organizationId) !== organizationId) {
      throw new BadRequestException(
        'templateProjectId does not reference a project in this organization',
      );
    }
    this.assertCanView(source, actingUser);
    const raw = source.toObject({ depopulate: true }) as Project;
    return {
      boardType: raw.boardType,
      workflow: raw.workflow,
      workflowsByType: raw.workflowsByType,
      components: raw.components,
      customFields: raw.customFields,
      customFieldOverridesByType: raw.customFieldOverridesByType,
      automationRules: raw.automationRules,
      issueTypes: raw.issueTypes,
      permissionSchemeId: raw.permissionSchemeId,
      notificationScheme: raw.notificationScheme,
      slaPolicy: raw.slaPolicy,
      securitySchemeId: raw.securitySchemeId,
      fieldPermissionSchemeId: raw.fieldPermissionSchemeId,
      categoryId: raw.categoryId,
    };
  }

  private async assertCategoryInOrg(categoryId: string, organizationId: string): Promise<void> {
    const exists = await this.projectCategoryModel.exists({
      _id: categoryId,
      organizationId: new Types.ObjectId(organizationId),
    });
    if (!exists) {
      throw new BadRequestException(
        'categoryId does not reference a category in this organization',
      );
    }
  }

  private assertValidDateRange(startDate: Date, dueDate: Date | null | undefined): void {
    if (dueDate && dueDate < startDate) {
      throw new BadRequestException('dueDate must be on or after startDate');
    }
  }
}
