import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Role } from 'src/common/enums/role.enum';
import { AuthenticatedUser } from 'src/common/interfaces/jwt-payload.interface';
import { TasksService } from 'src/modules/tasks/tasks.service';
import { CommentsService } from 'src/modules/comments/comments.service';
import { CommentsRepository } from 'src/modules/comments/comments.repository';
import { TasksRepository } from 'src/modules/tasks/tasks.repository';
import { UsersRepository } from 'src/modules/users/users.repository';
import { ProjectsService } from 'src/modules/projects/projects.service';
import { EventsGateway } from 'src/events/events.gateway';
import { NotificationsService } from 'src/notifications/notifications.service';

const ORG_A = 'org-a';
const ORG_B = 'org-b';
// CommentsService wraps both the taskId argument and actingUser.id in `new Types.ObjectId(...)`
// inside create() (unlike update()/softDelete(), which pass ids straight through to the
// repository), so those two need to be real 24-char hex strings, not arbitrary labels.
const TASK_ID = '507f1f77bcf86cd799439001';
const MEMBER_ID = '507f1f77bcf86cd799439002';
const STRANGER_ID = '507f1f77bcf86cd799439003';
const ADMIN_A_ID = '507f1f77bcf86cd799439004';
const ADMIN_B_ID = '507f1f77bcf86cd799439005';

function makeRawTask(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: TASK_ID,
    project: { toString: () => 'project-1' },
    organizationId: { toString: () => ORG_A },
    watcherIds: [],
    ...overrides,
  } as never;
}

function makeComment(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'comment-1',
    task: 'task-1',
    author: { toString: () => 'author-1' },
    body: 'original',
    editHistory: [],
    ...overrides,
  } as never;
}

function makeUser(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    id: 'author-1',
    email: 'a@a.com',
    role: Role.DEVELOPER,
    organizationId: ORG_A,
    ...overrides,
  };
}

describe('CommentsService', () => {
  let commentsRepository: jest.Mocked<
    Pick<
      CommentsRepository,
      'create' | 'findByIdActive' | 'paginateForTask' | 'updateById' | 'softDelete'
    >
  >;
  let tasksRepository: jest.Mocked<
    Pick<TasksRepository, 'findRawById' | 'logActivity' | 'addWatcher'>
  >;
  let usersRepository: jest.Mocked<Pick<UsersRepository, 'findByIds'>>;
  let projectsService: jest.Mocked<
    Pick<
      ProjectsService,
      | 'getActiveProjectOrThrow'
      | 'getWritableProjectOrThrow'
      | 'assertProjectIdWritable'
      | 'assertTaskProjectWritable'
      | 'isProjectMember'
      | 'membersWithRole'
    >
  >;
  let eventsGateway: jest.Mocked<Pick<EventsGateway, 'emitCommentCreated'>>;
  let notificationsService: jest.Mocked<
    Pick<
      NotificationsService,
      'notifyCommentAdded' | 'notifySchemeEvent' | 'notifyWatchers' | 'notifyMentioned'
    >
  >;
  let service: CommentsService;

  beforeEach(() => {
    commentsRepository = {
      create: jest.fn(),
      findByIdActive: jest.fn(),
      paginateForTask: jest.fn(),
      updateById: jest.fn(),
      softDelete: jest.fn(),
    };
    tasksRepository = {
      findRawById: jest.fn(),
      logActivity: jest.fn().mockResolvedValue(undefined),
      addWatcher: jest.fn().mockResolvedValue(undefined),
    };
    usersRepository = { findByIds: jest.fn().mockResolvedValue([]) };
    projectsService = {
      getActiveProjectOrThrow: jest.fn(),
      getWritableProjectOrThrow: jest.fn(),
      assertProjectIdWritable: jest.fn().mockResolvedValue(undefined),
      assertTaskProjectWritable: jest.fn().mockResolvedValue(undefined),
      isProjectMember: jest.fn(),
      membersWithRole: jest.fn().mockResolvedValue([]),
    };
    // Module 8 archiving guards - writes resolve the project the same way reads do.
    projectsService.getWritableProjectOrThrow.mockImplementation((id: string) =>
      projectsService.getActiveProjectOrThrow(id),
    );
    eventsGateway = { emitCommentCreated: jest.fn() };
    notificationsService = {
      notifyCommentAdded: jest.fn().mockResolvedValue(undefined),
      notifySchemeEvent: jest.fn().mockResolvedValue(undefined),
      notifyWatchers: jest.fn().mockResolvedValue(undefined),
      notifyMentioned: jest.fn().mockResolvedValue(undefined),
    };
    service = new CommentsService(
      commentsRepository as unknown as CommentsRepository,
      tasksRepository as unknown as TasksRepository,
      usersRepository as unknown as UsersRepository,
      projectsService as unknown as ProjectsService,
      eventsGateway as unknown as EventsGateway,
      notificationsService as unknown as NotificationsService,
      { fireAutomationTrigger: jest.fn() } as unknown as TasksService,
    );
  });

  describe('create', () => {
    it('lets a project member comment on the task, and broadcasts the event to the right room', async () => {
      const member = makeUser({ id: MEMBER_ID });
      tasksRepository.findRawById.mockResolvedValue(makeRawTask());
      projectsService.getActiveProjectOrThrow.mockResolvedValue({ id: 'project-1' } as never);
      projectsService.isProjectMember.mockReturnValue(true);
      commentsRepository.create.mockResolvedValue({ id: 'comment-1' } as never);
      commentsRepository.findByIdActive.mockResolvedValue(makeComment({ id: 'comment-1' }));

      const result = await service.create(TASK_ID, 'hello', member);

      expect(result.id).toBe('comment-1');
      expect(eventsGateway.emitCommentCreated).toHaveBeenCalledWith({
        taskId: TASK_ID,
        projectId: 'project-1',
        commentId: 'comment-1',
        authorId: MEMBER_ID,
      });
    });

    it('rejects a non-member from commenting', async () => {
      const nonMember = makeUser({ id: STRANGER_ID });
      tasksRepository.findRawById.mockResolvedValue(makeRawTask());
      projectsService.getActiveProjectOrThrow.mockResolvedValue({ id: 'project-1' } as never);
      projectsService.isProjectMember.mockReturnValue(false);

      await expect(service.create(TASK_ID, 'hello', nonMember)).rejects.toThrow(ForbiddenException);
      expect(commentsRepository.create).not.toHaveBeenCalled();
    });

    it('throws NotFoundException for a nonexistent task', async () => {
      tasksRepository.findRawById.mockResolvedValue(null);
      await expect(service.create(TASK_ID, 'hello', makeUser())).rejects.toThrow(NotFoundException);
    });

    it('lets a same-organization Admin comment without a membership check', async () => {
      const admin = makeUser({ id: ADMIN_A_ID, role: Role.ADMIN, organizationId: ORG_A });
      tasksRepository.findRawById.mockResolvedValue(makeRawTask());
      // Notification Schemes v2 fetches the project unconditionally (even on the Admin-bypass
      // path) to check for a configured Commented-event scheme - isProjectMember is still never
      // called for this path, which is the actual membership-bypass property being protected.
      projectsService.getActiveProjectOrThrow.mockResolvedValue({
        id: 'project-1',
        notificationScheme: [],
      } as never);
      commentsRepository.create.mockResolvedValue({ id: 'comment-1' } as never);
      commentsRepository.findByIdActive.mockResolvedValue(makeComment());

      await service.create(TASK_ID, 'hello', admin);

      expect(projectsService.isProjectMember).not.toHaveBeenCalled();
      expect(commentsRepository.create).toHaveBeenCalled();
    });

    it('SECURITY: rejects an Admin from a different organization, even for a valid task id', async () => {
      const crossOrgAdmin = makeUser({ id: ADMIN_B_ID, role: Role.ADMIN, organizationId: ORG_B });
      tasksRepository.findRawById.mockResolvedValue(
        makeRawTask({ organizationId: { toString: () => ORG_A } }),
      );
      projectsService.getActiveProjectOrThrow.mockResolvedValue({ id: 'project-1' } as never);
      projectsService.isProjectMember.mockReturnValue(false);

      await expect(service.create(TASK_ID, 'hello', crossOrgAdmin)).rejects.toThrow(
        ForbiddenException,
      );
      expect(commentsRepository.create).not.toHaveBeenCalled();
    });

    it('does not let a broadcast failure stop the comment from being created', async () => {
      const member = makeUser({ id: MEMBER_ID });
      tasksRepository.findRawById.mockResolvedValue(makeRawTask());
      projectsService.getActiveProjectOrThrow.mockResolvedValue({ id: 'project-1' } as never);
      projectsService.isProjectMember.mockReturnValue(true);
      commentsRepository.create.mockResolvedValue({ id: 'comment-1' } as never);
      commentsRepository.findByIdActive.mockResolvedValue(makeComment({ id: 'comment-1' }));
      eventsGateway.emitCommentCreated.mockImplementation(() => {
        throw new Error('socket server unavailable');
      });

      const result = await service.create(TASK_ID, 'hello', member);
      expect(result.id).toBe('comment-1');
    });

    it("notifies the task's assignee when someone else comments (new in this phase)", async () => {
      const member = makeUser({ id: MEMBER_ID });
      tasksRepository.findRawById.mockResolvedValue(
        makeRawTask({ title: 'Fix the bug', assignee: { toString: () => 'assignee-1' } }),
      );
      projectsService.getActiveProjectOrThrow.mockResolvedValue({ id: 'project-1' } as never);
      projectsService.isProjectMember.mockReturnValue(true);
      commentsRepository.create.mockResolvedValue({ id: 'comment-1' } as never);
      commentsRepository.findByIdActive.mockResolvedValue(makeComment({ id: 'comment-1' }));

      await service.create(TASK_ID, 'hello', member);

      expect(notificationsService.notifyCommentAdded).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: TASK_ID,
          taskTitle: 'Fix the bug',
          assigneeId: 'assignee-1',
          actorId: MEMBER_ID,
        }),
      );
    });

    it('Module 7 gap-closure: auto-watches the commenter', async () => {
      const member = makeUser({ id: MEMBER_ID });
      tasksRepository.findRawById.mockResolvedValue(makeRawTask());
      projectsService.getActiveProjectOrThrow.mockResolvedValue({ id: 'project-1' } as never);
      projectsService.isProjectMember.mockReturnValue(true);
      commentsRepository.create.mockResolvedValue({ id: 'comment-1' } as never);
      commentsRepository.findByIdActive.mockResolvedValue(makeComment({ id: 'comment-1' }));

      await service.create(TASK_ID, 'hello', member);

      expect(tasksRepository.addWatcher).toHaveBeenCalledWith(TASK_ID, MEMBER_ID);
    });

    it('does not call notifyCommentAdded for an unassigned task (regression)', async () => {
      const member = makeUser({ id: MEMBER_ID });
      tasksRepository.findRawById.mockResolvedValue(makeRawTask());
      projectsService.getActiveProjectOrThrow.mockResolvedValue({ id: 'project-1' } as never);
      projectsService.isProjectMember.mockReturnValue(true);
      commentsRepository.create.mockResolvedValue({ id: 'comment-1' } as never);
      commentsRepository.findByIdActive.mockResolvedValue(makeComment({ id: 'comment-1' }));

      await service.create(TASK_ID, 'hello', member);

      expect(notificationsService.notifyCommentAdded).not.toHaveBeenCalled();
    });
  });

  describe('notification scheme (Notification Schemes v2)', () => {
    it('a project with no notification scheme behaves identically to before this feature (regression)', async () => {
      const member = makeUser({ id: MEMBER_ID });
      tasksRepository.findRawById.mockResolvedValue(makeRawTask());
      projectsService.getActiveProjectOrThrow.mockResolvedValue({
        id: 'project-1',
        notificationScheme: [],
      } as never);
      projectsService.isProjectMember.mockReturnValue(true);
      commentsRepository.create.mockResolvedValue({ id: 'comment-1' } as never);
      commentsRepository.findByIdActive.mockResolvedValue(makeComment({ id: 'comment-1' }));

      await service.create(TASK_ID, 'hello', member);

      expect(notificationsService.notifySchemeEvent).not.toHaveBeenCalled();
    });

    it('additionally notifies a scheme-configured role on Commented, on top of the hardcoded assignee notification', async () => {
      const member = makeUser({ id: MEMBER_ID });
      tasksRepository.findRawById.mockResolvedValue(
        makeRawTask({ title: 'Fix the bug', assignee: { toString: () => 'assignee-1' } }),
      );
      projectsService.getActiveProjectOrThrow.mockResolvedValue({
        id: 'project-1',
        organizationId: { toString: () => ORG_A },
        notificationScheme: [
          { event: 'Commented', notifyRoles: [Role.MANAGER], channels: ['InApp'] },
        ],
      } as never);
      projectsService.isProjectMember.mockReturnValue(true);
      projectsService.membersWithRole.mockResolvedValue([
        { id: 'manager-1', email: 'manager@a.com' } as never,
      ]);
      commentsRepository.create.mockResolvedValue({ id: 'comment-1' } as never);
      commentsRepository.findByIdActive.mockResolvedValue(makeComment({ id: 'comment-1' }));

      await service.create(TASK_ID, 'hello', member);

      expect(notificationsService.notifyCommentAdded).toHaveBeenCalled();
      expect(projectsService.membersWithRole).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'project-1' }),
        Role.MANAGER,
      );
      expect(notificationsService.notifySchemeEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          recipient: expect.objectContaining({ id: 'manager-1' }),
          event: 'Commented',
          channels: ['InApp'],
        }),
      );
    });
  });

  describe('paginateForTask', () => {
    it('rejects a non-member from listing comments', async () => {
      tasksRepository.findRawById.mockResolvedValue(makeRawTask());
      projectsService.getActiveProjectOrThrow.mockResolvedValue({ id: 'project-1' } as never);
      projectsService.isProjectMember.mockReturnValue(false);

      await expect(
        service.paginateForTask(TASK_ID, 1, 20, 'desc', makeUser({ id: STRANGER_ID })),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('update / softDelete (assertCanModify)', () => {
    it('lets the author edit their own comment', async () => {
      commentsRepository.findByIdActive.mockResolvedValue(makeComment());
      commentsRepository.updateById.mockResolvedValue(makeComment({ body: 'edited' }));

      const result = await service.update('comment-1', 'edited', makeUser({ id: 'author-1' }));
      expect(result.body).toBe('edited');
    });

    it('Module 7 gap-closure: snapshots the outgoing body into editHistory before overwriting it', async () => {
      commentsRepository.findByIdActive.mockResolvedValue(
        makeComment({ body: 'original', editHistory: [] }),
      );
      commentsRepository.updateById.mockResolvedValue(makeComment({ body: 'edited' }));

      await service.update('comment-1', 'edited', makeUser({ id: 'author-1' }));

      expect(commentsRepository.updateById).toHaveBeenCalledWith(
        'comment-1',
        expect.objectContaining({
          body: 'edited',
          editHistory: [expect.objectContaining({ body: 'original' })],
        }),
      );
    });

    it("rejects a non-author, non-admin from editing someone else's comment", async () => {
      commentsRepository.findByIdActive.mockResolvedValue(makeComment());
      await expect(
        service.update('comment-1', 'edited', makeUser({ id: 'other-dev' })),
      ).rejects.toThrow(ForbiddenException);
    });

    it('lets a same-organization Admin edit any comment', async () => {
      commentsRepository.findByIdActive.mockResolvedValue(makeComment());
      tasksRepository.findRawById.mockResolvedValue(
        makeRawTask({ organizationId: { toString: () => ORG_A } }),
      );
      commentsRepository.updateById.mockResolvedValue(makeComment({ body: 'edited by admin' }));

      const result = await service.update(
        'comment-1',
        'edited by admin',
        makeUser({ id: 'admin-1', role: Role.ADMIN, organizationId: ORG_A }),
      );
      expect(result.body).toBe('edited by admin');
    });

    it('SECURITY: rejects an Admin from a different organization from editing the comment', async () => {
      commentsRepository.findByIdActive.mockResolvedValue(makeComment());
      tasksRepository.findRawById.mockResolvedValue(
        makeRawTask({ organizationId: { toString: () => ORG_A } }),
      );

      await expect(
        service.update(
          'comment-1',
          'edited',
          makeUser({ id: 'admin-2', role: Role.ADMIN, organizationId: ORG_B }),
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(commentsRepository.updateById).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the comment does not exist (or is already deleted)', async () => {
      commentsRepository.findByIdActive.mockResolvedValue(null);
      await expect(service.update('missing', 'x', makeUser())).rejects.toThrow(NotFoundException);
      await expect(service.softDelete('missing', makeUser())).rejects.toThrow(NotFoundException);
    });

    it('lets the author soft-delete their own comment', async () => {
      commentsRepository.findByIdActive.mockResolvedValue(makeComment());
      await service.softDelete('comment-1', makeUser({ id: 'author-1' }));
      expect(commentsRepository.softDelete).toHaveBeenCalledWith('comment-1');
    });

    it("rejects a non-author, non-admin from deleting someone else's comment", async () => {
      commentsRepository.findByIdActive.mockResolvedValue(makeComment());
      await expect(service.softDelete('comment-1', makeUser({ id: 'other-dev' }))).rejects.toThrow(
        ForbiddenException,
      );
      expect(commentsRepository.softDelete).not.toHaveBeenCalled();
    });
  });
});
