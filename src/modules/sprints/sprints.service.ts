import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { buildPaginationMeta } from '../../common/utils/pagination.util';
import { extractId } from '../../common/utils/mongo.util';
import { SprintStatus } from '../../common/enums/sprint-status.enum';
import { StatusCategory } from '../../common/enums/status-category.enum';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { ProjectsService } from '../projects/projects.service';
import { ProjectDocument } from '../projects/schemas/project.schema';
import {
  NotificationSchemeEvent,
  resolveNotificationSchemeRule,
} from '../projects/schemas/notification-scheme.schema';
import { Task, TaskDocument } from '../tasks/schemas/task.schema';
import {
  TaskActivity,
  TaskActivityAction,
  TaskActivityDocument,
} from '../tasks/schemas/task-activity.schema';
import { NotificationsService } from '../../notifications/notifications.service';
import { SprintsRepository } from './sprints.repository';
import { SprintDocument } from './schemas/sprint.schema';
import { SprintActivityAction } from './schemas/sprint-activity.schema';
import { isLegalSprintTransition, legalSprintTransitions } from './sprint-status.rules';
import { nextAppendRank } from '../tasks/utils/rank.util';
import { CreateSprintDto } from './dto/create-sprint.dto';
import { UpdateSprintDto } from './dto/update-sprint.dto';
import { CompleteSprintDto } from './dto/complete-sprint.dto';
import { ListSprintsDto } from './dto/list-sprints.dto';
import { SprintBurndownResult, computeBurndown } from './sprint-reports.util';
import { SprintRetrospectiveResult, computeRetrospective } from './sprint-retrospective.util';
import { SprintPlanningSuggestion, suggestSprintScope } from './sprint-planning.util';

export interface SprintVelocityEntry {
  sprintId: string;
  name: string;
  completedAt: Date | null;
  completedPoints: number;
  completedCount: number;
}

const DEFAULT_VELOCITY_LIMIT = 5;
const MAX_VELOCITY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 50;

@Injectable()
export class SprintsService {
  constructor(
    private readonly sprintsRepository: SprintsRepository,
    private readonly projectsService: ProjectsService,
    private readonly notificationsService: NotificationsService,
    @InjectModel(Task.name) private readonly taskModel: Model<TaskDocument>,
    @InjectModel(TaskActivity.name) private readonly taskActivityModel: Model<TaskActivityDocument>,
  ) {}

  async create(
    projectId: string,
    dto: CreateSprintDto,
    actingUser: AuthenticatedUser,
  ): Promise<SprintDocument> {
    const project = await this.projectsService.getWritableProjectOrThrow(projectId);
    await this.projectsService.assertUserCanManageOrGranted(
      project,
      actingUser,
      'canManageSprints',
    );

    const startDate = new Date(dto.startDate);
    const endDate = this.resolveEndDate(startDate, dto.durationWeeks, dto.endDate);
    this.assertValidDateRange(startDate, endDate);

    const sprint = await this.sprintsRepository.create({
      name: dto.name,
      goal: dto.goal ?? '',
      project: new Types.ObjectId(project.id),
      startDate,
      endDate,
      capacityPoints: dto.capacityPoints ?? null,
      createdBy: new Types.ObjectId(actingUser.id),
      organizationId: project.organizationId,
    });

    await this.sprintsRepository.logActivity(
      sprint.id,
      actingUser.id,
      SprintActivityAction.CREATED,
    );
    return this.sprintsRepository.findByIdActive(sprint.id) as Promise<SprintDocument>;
  }

  async paginate(projectId: string, query: ListSprintsDto, actingUser: AuthenticatedUser) {
    const project = await this.projectsService.getActiveProjectOrThrow(projectId);
    this.projectsService.assertUserCanView(project, actingUser);
    const { data, total } = await this.sprintsRepository.paginate(projectId, query);
    return { data, meta: buildPaginationMeta(total, query.page, query.limit) };
  }

  async findActive(
    projectId: string,
    actingUser: AuthenticatedUser,
  ): Promise<SprintDocument | null> {
    const project = await this.projectsService.getActiveProjectOrThrow(projectId);
    this.projectsService.assertUserCanView(project, actingUser);
    return this.sprintsRepository.findActiveSprintForProject(projectId);
  }

  async findOneScoped(
    projectId: string,
    sprintId: string,
    actingUser: AuthenticatedUser,
  ): Promise<SprintDocument> {
    const project = await this.projectsService.getActiveProjectOrThrow(projectId);
    this.projectsService.assertUserCanView(project, actingUser);
    return this.getActiveOrThrow(sprintId, projectId);
  }

  async update(
    projectId: string,
    sprintId: string,
    dto: UpdateSprintDto,
    actingUser: AuthenticatedUser,
  ): Promise<SprintDocument> {
    const project = await this.projectsService.getWritableProjectOrThrow(projectId);
    await this.projectsService.assertUserCanManageOrGranted(
      project,
      actingUser,
      'canManageSprints',
    );
    const sprint = await this.getActiveOrThrow(sprintId, projectId);

    if (sprint.status === SprintStatus.COMPLETED) {
      throw new ConflictException('A completed sprint cannot be edited');
    }

    const nextStartDate = dto.startDate ? new Date(dto.startDate) : sprint.startDate;
    const nextEndDate = dto.durationWeeks
      ? this.resolveEndDate(nextStartDate, dto.durationWeeks)
      : dto.endDate
        ? new Date(dto.endDate)
        : sprint.endDate;
    this.assertValidDateRange(nextStartDate, nextEndDate);

    const updated = await this.sprintsRepository.updateById(sprintId, {
      ...(dto.name ? { name: dto.name } : {}),
      ...(dto.goal !== undefined ? { goal: dto.goal } : {}),
      ...(dto.startDate ? { startDate: nextStartDate } : {}),
      ...(dto.endDate || dto.durationWeeks ? { endDate: nextEndDate } : {}),
      ...(dto.capacityPoints !== undefined ? { capacityPoints: dto.capacityPoints } : {}),
    });
    await this.sprintsRepository.logActivity(sprintId, actingUser.id, SprintActivityAction.UPDATED);
    return updated!;
  }

  async start(
    projectId: string,
    sprintId: string,
    actingUser: AuthenticatedUser,
  ): Promise<SprintDocument> {
    const project = await this.projectsService.getWritableProjectOrThrow(projectId);
    await this.projectsService.assertUserCanManageOrGranted(
      project,
      actingUser,
      'canManageSprints',
    );
    const sprint = await this.getActiveOrThrow(sprintId, projectId);

    this.assertLegalTransition(sprint.status, SprintStatus.ACTIVE);

    const existingActive = await this.sprintsRepository.findActiveSprintForProject(projectId);
    if (existingActive) {
      throw new ConflictException(
        `Sprint "${existingActive.name}" is already active for this project - complete it first`,
      );
    }

    // Snapshot the sprint's issue set at the moment it locks (BRD 6.3) - the Active Sprint view
    // diffs against this to show a "+N/-M since start" scope-change indicator.
    const initialTasks = await this.taskModel
      .find({ sprint: sprint._id, deletedAt: null }, { _id: 1 })
      .lean();

    const updated = await this.sprintsRepository.updateById(sprintId, {
      status: SprintStatus.ACTIVE,
      startedAt: new Date(),
      initialTaskIds: initialTasks.map((t) => t._id),
    });
    await this.sprintsRepository.logActivity(
      sprintId,
      actingUser.id,
      SprintActivityAction.STARTED,
      sprint.status,
      SprintStatus.ACTIVE,
    );
    await this.notifyScheme(project, NotificationSchemeEvent.SPRINT_STARTED, sprint.name);
    return updated!;
  }

  async complete(
    projectId: string,
    sprintId: string,
    dto: CompleteSprintDto,
    actingUser: AuthenticatedUser,
  ): Promise<SprintDocument> {
    const project = await this.projectsService.getWritableProjectOrThrow(projectId);
    await this.projectsService.assertUserCanManageOrGranted(
      project,
      actingUser,
      'canManageSprints',
    );
    const sprint = await this.getActiveOrThrow(sprintId, projectId);

    this.assertLegalTransition(sprint.status, SprintStatus.COMPLETED);

    // BRD 6.3's "PM's choice": incomplete issues either go to the backlog (default, unchanged
    // behavior) or a chosen Planned sprint - never Active/Completed, since dropping tasks into an
    // already-locked or closed sprint would defeat the point of either state.
    let destinationLabel = 'backlog';
    let destinationSprintObjectId: Types.ObjectId | null = null;
    if (dto.nextSprintId) {
      const nextSprint = await this.getActiveOrThrow(dto.nextSprintId, projectId);
      if (nextSprint.status !== SprintStatus.PLANNED) {
        throw new BadRequestException('The next sprint must be Planned');
      }
      destinationSprintObjectId = nextSprint._id as Types.ObjectId;
      destinationLabel = `sprint "${nextSprint.name}"`;
    }

    // Only non-Done-category tasks move - Done tasks keep their sprint reference permanently, so
    // a completed sprint's history still shows what it actually finished. Category-based (not the
    // literal "Done") so this works under a custom workflow's differently-named Done status too.
    const incompleteTasks = await this.taskModel
      .find(
        { sprint: sprint._id, deletedAt: null, statusCategory: { $ne: StatusCategory.DONE } },
        { rank: 1 },
      )
      .sort({ rank: 1 })
      .lean();
    const doneCount = await this.taskModel.countDocuments({
      sprint: sprint._id,
      deletedAt: null,
      statusCategory: StatusCategory.DONE,
    });
    const totalCount = doneCount + incompleteTasks.length;
    const completionRatePercent =
      totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : null;

    if (destinationSprintObjectId) {
      const destId = destinationSprintObjectId;
      const maxRankDoc = await this.taskModel
        .findOne({ project: sprint.project, sprint: destId, deletedAt: null })
        .sort({ rank: -1 })
        .select('rank')
        .lean();
      let rank = nextAppendRank(maxRankDoc?.rank ?? null);
      for (const task of incompleteTasks) {
        await this.taskModel.updateOne({ _id: task._id }, { sprint: destId, rank });
        rank = nextAppendRank(rank);
      }
    } else {
      await this.taskModel.updateMany(
        { sprint: sprint._id, deletedAt: null, statusCategory: { $ne: StatusCategory.DONE } },
        { sprint: null },
      );
    }

    const updated = await this.sprintsRepository.updateById(sprintId, {
      status: SprintStatus.COMPLETED,
      completedAt: new Date(),
      completionRatePercent,
    });
    await this.sprintsRepository.logActivity(
      sprintId,
      actingUser.id,
      SprintActivityAction.COMPLETED,
      sprint.status,
      `${incompleteTasks.length} task(s) moved to ${destinationLabel}`,
    );
    await this.notifyScheme(project, NotificationSchemeEvent.SPRINT_COMPLETED, sprint.name);
    return updated!;
  }

  async remove(projectId: string, sprintId: string, actingUser: AuthenticatedUser): Promise<void> {
    const project = await this.projectsService.getWritableProjectOrThrow(projectId);
    await this.projectsService.assertUserCanManageOrGranted(
      project,
      actingUser,
      'canManageSprints',
    );
    const sprint = await this.getActiveOrThrow(sprintId, projectId);

    if (sprint.status !== SprintStatus.PLANNED) {
      throw new ConflictException('Only a Planned sprint can be deleted');
    }

    await this.sprintsRepository.softDelete(sprintId);
    await this.sprintsRepository.logActivity(sprintId, actingUser.id, SprintActivityAction.DELETED);
  }

  async listActivity(
    projectId: string,
    sprintId: string,
    page: number,
    limit: number,
    actingUser: AuthenticatedUser,
  ) {
    const project = await this.projectsService.getActiveProjectOrThrow(projectId);
    this.projectsService.assertUserCanView(project, actingUser);
    await this.getActiveOrThrow(sprintId, projectId);
    const { data, total } = await this.sprintsRepository.paginateActivity(sprintId, page, limit);
    return { data, meta: buildPaginationMeta(total, page, limit) };
  }

  /**
   * Story points (and issue count) completed per sprint, for the last `limit` completed sprints -
   * the BRD's Velocity report. A Done-category task keeps its `sprint` reference forever (see
   * `complete()` above), so this stays accurate long after a sprint closes. Read-only; view access
   * only, matching every other GET route on this controller.
   */
  async velocity(
    projectId: string,
    actingUser: AuthenticatedUser,
    limit = DEFAULT_VELOCITY_LIMIT,
  ): Promise<SprintVelocityEntry[]> {
    const project = await this.projectsService.getActiveProjectOrThrow(projectId);
    this.projectsService.assertUserCanView(project, actingUser);

    const safeLimit = Number.isFinite(limit) ? limit : DEFAULT_VELOCITY_LIMIT;
    const clampedLimit = Math.min(Math.max(safeLimit, 1), MAX_VELOCITY_LIMIT);
    const sprints = await this.sprintsRepository.findCompletedForProject(projectId, clampedLimit);
    if (sprints.length === 0) return [];

    const sprintIds = sprints.map((s) => s._id);
    const rows: Array<{ _id: Types.ObjectId; completedPoints: number; completedCount: number }> =
      await this.taskModel.aggregate([
        {
          $match: {
            sprint: { $in: sprintIds },
            statusCategory: StatusCategory.DONE,
            deletedAt: null,
          },
        },
        {
          $group: {
            _id: '$sprint',
            completedPoints: { $sum: { $ifNull: ['$storyPoints', 0] } },
            completedCount: { $sum: 1 },
          },
        },
      ]);
    const byId = new Map(rows.map((r) => [r._id.toString(), r]));

    return sprints.map((sprint) => {
      const row = byId.get(sprint.id);
      return {
        sprintId: sprint.id,
        name: sprint.name,
        completedAt: sprint.completedAt,
        completedPoints: row?.completedPoints ?? 0,
        completedCount: row?.completedCount ?? 0,
      };
    });
  }

  /**
   * Remaining work (story points and issue count) per day of the sprint, alongside an ideal
   * straight-line-to-zero-by-endDate reference - the BRD's Burndown chart. Computed from each
   * task *currently* referencing the sprint and its `completedAt` timestamp - a simplified,
   * current-scope model (see the Sprint Reporting Depth plan's scope note), not a full historical
   * replay of scope changes. A sprint that has never been started has nothing to plot yet.
   */
  async burndown(
    projectId: string,
    sprintId: string,
    actingUser: AuthenticatedUser,
  ): Promise<SprintBurndownResult> {
    const project = await this.projectsService.getActiveProjectOrThrow(projectId);
    this.projectsService.assertUserCanView(project, actingUser);
    const sprint = await this.getActiveOrThrow(sprintId, projectId);

    if (!sprint.startedAt) {
      return { points: [], hasStoryPoints: false };
    }

    const tasks = await this.taskModel
      .find({ sprint: sprint._id, deletedAt: null }, { storyPoints: 1, completedAt: 1 })
      .lean();

    return computeBurndown(tasks, sprint.startedAt, sprint.endDate, sprint.completedAt, new Date());
  }

  /**
   * Module 9's sprint retrospective: planned vs. completed scope, mid-sprint scope changes, and
   * carryover - see `sprint-retrospective.util.ts`'s `computeRetrospective` for the pure
   * aggregation and exactly what each figure means. `Sprint.initialTaskIds` (locked by `start()`)
   * is the planned scope; tasks added/removed after that are found via `TaskActivity`'s
   * SPRINT_ASSIGNED/SPRINT_REMOVED log (logged by `TasksService.updateSprint` - not by this
   * service's own `complete()`, whose end-of-sprint carryover is a bulk update, not a per-task
   * "removal", which is exactly why carryover is reported separately from an explicit removal).
   */
  async retrospective(
    projectId: string,
    sprintId: string,
    actingUser: AuthenticatedUser,
  ): Promise<SprintRetrospectiveResult> {
    const project = await this.projectsService.getActiveProjectOrThrow(projectId);
    this.projectsService.assertUserCanView(project, actingUser);
    const sprint = await this.getActiveOrThrow(sprintId, projectId);

    if (!sprint.startedAt) {
      return {
        plannedCount: 0,
        plannedPoints: 0,
        addedCount: 0,
        addedPoints: 0,
        completedCount: 0,
        completedPoints: 0,
        removedCount: 0,
        removedPoints: 0,
        carryoverCount: 0,
        carryoverPoints: 0,
        completionRatePercent: null,
      };
    }

    const sprintObjectId = sprint._id as Types.ObjectId;
    const initialIdSet = new Set(sprint.initialTaskIds.map((id) => id.toString()));

    const initialScopeTasks = sprint.initialTaskIds.length
      ? await this.taskModel
          .find({ _id: { $in: sprint.initialTaskIds } }, { storyPoints: 1, statusCategory: 1 })
          .lean()
      : [];

    const addedActivities = await this.taskActivityModel
      .find({
        action: TaskActivityAction.SPRINT_ASSIGNED,
        to: sprintId,
        createdAt: { $gt: sprint.startedAt },
      })
      .select('task')
      .lean();
    const addedIds = [...new Set(addedActivities.map((a) => a.task.toString()))].filter(
      (id) => !initialIdSet.has(id),
    );
    const addedScopeTasks = addedIds.length
      ? await this.taskModel
          .find({ _id: { $in: addedIds } }, { storyPoints: 1, statusCategory: 1 })
          .lean()
      : [];

    const removedActivities = await this.taskActivityModel
      .find({
        action: TaskActivityAction.SPRINT_REMOVED,
        from: sprintId,
        createdAt: { $gt: sprint.startedAt, $lt: sprint.completedAt ?? new Date() },
      })
      .select('task')
      .lean();
    const removedCandidateIds = [...new Set(removedActivities.map((a) => a.task.toString()))];
    // A task removed and later re-added to this same sprint isn't genuinely lost scope - excluded
    // by only counting ids that are NOT currently back in this sprint.
    const removedTasks = removedCandidateIds.length
      ? await this.taskModel
          .find(
            { _id: { $in: removedCandidateIds }, sprint: { $ne: sprintObjectId } },
            { storyPoints: 1 },
          )
          .lean()
      : [];

    // The set actually eligible to be "completed" or "carried over" is planned+added MINUS
    // anything explicitly removed - a removed task is no longer part of what the sprint needs to
    // finish, even though it still counts toward the raw addedCount/addedPoints churn figure.
    const removedIdSet = new Set(removedTasks.map((t) => t._id.toString()));
    const activeScopeTasks = [...initialScopeTasks, ...addedScopeTasks].filter(
      (t) => !removedIdSet.has(t._id.toString()),
    );

    return computeRetrospective(initialScopeTasks, addedScopeTasks, activeScopeTasks, removedTasks);
  }

  /**
   * Module 10's deterministic sprint-planning suggestion (NOT an LLM call - see
   * `sprint-planning.util.ts`'s own doc comment): which ranked backlog items would fit a Planned
   * sprint's capacity (or, absent a set capacity, the project's recent average velocity). Only
   * valid before a sprint starts - once Active, `initialTaskIds` is the record of what was
   * actually planned, and this suggestion no longer applies.
   */
  async planningSuggestion(
    projectId: string,
    sprintId: string,
    actingUser: AuthenticatedUser,
  ): Promise<SprintPlanningSuggestion> {
    const project = await this.projectsService.getActiveProjectOrThrow(projectId);
    this.projectsService.assertUserCanView(project, actingUser);
    const sprint = await this.getActiveOrThrow(sprintId, projectId);

    if (sprint.status !== SprintStatus.PLANNED) {
      throw new BadRequestException('A planning suggestion is only available for a Planned sprint');
    }

    const backlog = await this.taskModel
      .find(
        {
          project: project._id,
          sprint: null,
          deletedAt: null,
          statusCategory: { $ne: StatusCategory.DONE },
        },
        { storyPoints: 1 },
      )
      .sort({ rank: 1 })
      .limit(200)
      .lean();

    const velocityEntries = await this.velocity(projectId, actingUser, DEFAULT_VELOCITY_LIMIT);
    const averageVelocityPoints = velocityEntries.length
      ? Math.round(
          velocityEntries.reduce((sum, e) => sum + e.completedPoints, 0) / velocityEntries.length,
        )
      : null;
    const averageVelocityCount = velocityEntries.length
      ? Math.round(
          velocityEntries.reduce((sum, e) => sum + e.completedCount, 0) / velocityEntries.length,
        )
      : null;

    return suggestSprintScope(
      backlog.map((t) => ({ id: t._id.toString(), storyPoints: t.storyPoints })),
      sprint.capacityPoints,
      averageVelocityPoints,
      averageVelocityCount,
    );
  }

  /** BRD 6.3's Sprint History: every past (Completed) sprint for a project, most-recent-last,
   * with its date range/goal/completion rate already on the document (`completionRatePercent`,
   * frozen at completion time - see `complete()`'s own comment on why it can't be recomputed
   * later). Read-only; view access only, matching every other GET route on this controller. */
  async history(projectId: string, actingUser: AuthenticatedUser): Promise<SprintDocument[]> {
    const project = await this.projectsService.getActiveProjectOrThrow(projectId);
    this.projectsService.assertUserCanView(project, actingUser);
    return this.sprintsRepository.findCompletedForProject(projectId, MAX_HISTORY_LIMIT);
  }

  /** Used by TasksService.updateSprint to validate a sprint before attaching a task to it. */
  async getActiveOrThrow(sprintId: string, projectId: string): Promise<SprintDocument> {
    const sprint = await this.sprintsRepository.findByIdActiveInProject(sprintId, projectId);
    if (!sprint) throw new NotFoundException('Sprint not found');
    return sprint;
  }

  private assertLegalTransition(from: SprintStatus, to: SprintStatus): void {
    if (from === to) return;
    if (!isLegalSprintTransition(from, to)) {
      throw new ConflictException(
        `Cannot transition from ${from} to ${to}. Allowed: ${legalSprintTransitions(from).join(', ') || 'none'}`,
      );
    }
  }

  private assertValidDateRange(startDate: Date, endDate: Date): void {
    if (endDate < startDate) {
      throw new BadRequestException('endDate must be on or after startDate');
    }
  }

  /** BRD 6.3's sprint duration presets - a preset always wins over an explicit endDate (the DTO
   * documents this), computed as a plain calendar-day offset (no timezone/business-day logic,
   * matching every other date field in this codebase). Falls back to the given endDate for a
   * custom range, and throws if neither is present (only reachable from `create`, where the DTO
   * requires one or the other). */
  private resolveEndDate(startDate: Date, durationWeeks?: number, endDate?: string): Date {
    if (durationWeeks) {
      const computed = new Date(startDate);
      computed.setDate(computed.getDate() + durationWeeks * 7);
      return computed;
    }
    if (endDate) return new Date(endDate);
    throw new BadRequestException('Either endDate or durationWeeks is required');
  }

  /** Fires the project's admin-configured Notification Scheme entry for `event`, if one is
   * configured (Notification Schemes v2). Sprint start/complete fire zero notifications of any
   * kind today, so this is the only source of notifications for these two events - a no-op for
   * any project that hasn't configured a scheme for them, which is every existing project. */
  private async notifyScheme(
    project: ProjectDocument,
    event: NotificationSchemeEvent,
    sprintName: string,
  ): Promise<void> {
    const rule = resolveNotificationSchemeRule(project, event);
    if (!rule) return;

    for (const role of rule.notifyRoles) {
      const members = await this.projectsService.membersWithRole(project, role);
      for (const member of members) {
        await this.notificationsService.notifySchemeEvent({
          recipient: {
            id: member.id,
            email: member.email,
            organizationId: extractId(project.organizationId),
          },
          event,
          channels: rule.channels,
          title: `[${event}] ${sprintName}`,
          message: `Your project's notification scheme flagged sprint "${sprintName}" for the ${event} event`,
        });
      }
    }
  }
}
