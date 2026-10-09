import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { ConfigService } from '@nestjs/config';
import { CustomRolesService } from '../custom-roles/custom-roles.service';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AppConfig } from '../../config/configuration';
import { OrgRole, Role } from '../../common/enums/role.enum';
import { StatusCategory } from '../../common/enums/status-category.enum';
import { TaskStatus } from '../../common/enums/task-status.enum';
import { buildPaginationMeta } from '../../common/utils/pagination.util';
import { extractId } from '../../common/utils/mongo.util';
import { PaginatedResponseDto } from '../../common/dto/paginated-response.dto';
import { Task, TaskDocument } from '../tasks/schemas/task.schema';
import { UsersRepository } from './users.repository';
import { UserDocument } from './schemas/user.schema';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateOwnProfileDto } from './dto/update-own-profile.dto';
import { ListUsersDto } from './dto/list-users.dto';

export interface UserWorkload {
  userId: string;
  name: string;
  total: number;
  todo: number;
  inProgress: number;
  review: number;
  done: number;
  overdue: number;
  completionRate: number;
}

@Injectable()
export class UsersService {
  constructor(
    private readonly usersRepository: UsersRepository,
    private readonly configService: ConfigService<AppConfig, true>,
    @InjectModel(Task.name) private readonly taskModel: Model<TaskDocument>,
    private readonly customRolesService: CustomRolesService,
  ) {}

  async create(dto: CreateUserDto, organizationId: string): Promise<UserDocument> {
    await this.assertEmailAvailable(dto.email);
    const assignment = await this.customRolesService.resolveAssignment(
      organizationId,
      dto.role,
      dto.customRoleId,
    );
    const passwordHash = await this.hashPassword(dto.password);
    return this.usersRepository.create({
      name: dto.name,
      email: dto.email.toLowerCase(),
      passwordHash,
      role: assignment.role,
      customRoleId: assignment.customRoleId,
      organizationId: new Types.ObjectId(organizationId),
    });
  }

  async findByEmailWithPassword(email: string): Promise<UserDocument | null> {
    return this.usersRepository.findByEmail(email);
  }

  async findByIdOrThrow(id: string): Promise<UserDocument> {
    const user = await this.usersRepository.findById(id);
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  /**
   * Same as findByIdOrThrow, but for admin-facing lookups of *another* user: throws
   * NotFoundException (not Forbidden) on a cross-org id, so a cross-org guess is
   * indistinguishable from "no such user at all" rather than confirming the id exists elsewhere.
   */
  /**
   * Module 8 gap-closure: true only if this user may (still) be impersonating someone in
   * `organizationId` - an active Admin of that same org. Re-checked on every impersonated request,
   * so demoting/deactivating the Admin ends their "view as" session immediately.
   */
  async isActiveAdminOfOrg(id: string, organizationId: string | null): Promise<boolean> {
    const user = await this.usersRepository.findById(id);
    return (
      !!user &&
      user.isActive &&
      user.role === Role.ADMIN &&
      !!organizationId &&
      extractId(user.organizationId) === organizationId
    );
  }

  async findByIdInOrgOrThrow(id: string, organizationId: string): Promise<UserDocument> {
    const user = await this.findByIdOrThrow(id);
    if (extractId(user.organizationId) !== organizationId) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  async paginate(
    query: ListUsersDto,
    organizationId: string,
  ): Promise<PaginatedResponseDto<UserDocument>> {
    const { data, total } = await this.usersRepository.paginate(query, organizationId);
    return { data, meta: buildPaginationMeta(total, query.page, query.limit) };
  }

  async assignable(organizationId: string): Promise<UserDocument[]> {
    return this.usersRepository.findAssignable(organizationId);
  }

  async update(id: string, dto: UpdateUserDto, organizationId: string): Promise<UserDocument> {
    await this.findByIdInOrgOrThrow(id, organizationId);
    if (dto.email) await this.assertEmailAvailable(dto.email, id);
    const updated = await this.usersRepository.updateById(id, {
      ...(dto.name ? { name: dto.name } : {}),
      ...(dto.email ? { email: dto.email.toLowerCase() } : {}),
    });
    if (!updated) throw new NotFoundException('User not found');
    return updated;
  }

  /**
   * Module 11's self-service profile update (`PATCH auth/me`) - same field set and validation as
   * the Admin-facing `update()` above, but deliberately org-agnostic (no `findByIdInOrgOrThrow`
   * existence check): the caller is always updating themselves, already resolved from their own
   * JWT, so there's no id to validate against an org - this is also what lets a PlatformAdmin
   * (who has no organizationId at all) use the same self-service route.
   */
  async updateOwnProfile(id: string, dto: UpdateOwnProfileDto): Promise<UserDocument> {
    if (dto.email) await this.assertEmailAvailable(dto.email, id);
    const updated = await this.usersRepository.updateById(id, {
      ...(dto.name ? { name: dto.name } : {}),
      ...(dto.email ? { email: dto.email.toLowerCase() } : {}),
      ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
    });
    if (!updated) throw new NotFoundException('User not found');
    return updated;
  }

  /** Changes a user's role; returns the before/after labels (custom role name, else built-in
   * role) for the audit log. */
  async updateRole(
    id: string,
    role: OrgRole,
    actingUserId: string,
    organizationId: string,
    customRoleId?: string | null,
  ): Promise<{ user: UserDocument; from: string; to: string }> {
    if (id === actingUserId) {
      throw new ConflictException('Admins cannot change their own role');
    }
    const current = await this.findByIdInOrgOrThrow(id, organizationId);
    const from = await this.roleLabel(current);
    const assignment = await this.customRolesService.resolveAssignment(
      organizationId,
      role,
      customRoleId,
    );
    const updated = await this.usersRepository.updateById(id, {
      role: assignment.role,
      customRoleId: assignment.customRoleId,
    });
    if (!updated) throw new NotFoundException('User not found');
    return { user: updated, from, to: assignment.label };
  }

  /** "QA" for a user with that custom role, else their built-in role. */
  async roleLabel(user: Pick<UserDocument, 'role' | 'customRoleId'>): Promise<string> {
    return (await this.customRolesService.summaryFor(user.customRoleId))?.name ?? user.role;
  }

  async updateStatus(
    id: string,
    isActive: boolean,
    actingUserId: string,
    organizationId: string,
  ): Promise<UserDocument> {
    if (id === actingUserId && !isActive) {
      throw new ConflictException('Admins cannot deactivate themselves');
    }
    await this.findByIdInOrgOrThrow(id, organizationId);
    const updated = await this.usersRepository.updateById(id, { isActive });
    if (!updated) throw new NotFoundException('User not found');
    return updated;
  }

  async validatePassword(user: UserDocument, plain: string): Promise<boolean> {
    return bcrypt.compare(plain, user.passwordHash);
  }

  /** Also clears a pending forced change - any password the user picks themselves satisfies it. */
  async setPassword(id: string, newPassword: string): Promise<void> {
    const passwordHash = await this.hashPassword(newPassword);
    await this.usersRepository.updateById(id, { passwordHash, mustChangePassword: false });
  }

  /**
   * The account an accepted project invite turns into. `passwordHash` is the invite's own hash
   * of the temporary password (the plain text is never stored anywhere), and the user must set
   * their own password before doing anything else.
   */
  async createFromInvite(input: {
    name: string;
    email: string;
    role: OrgRole;
    customRoleId?: Types.ObjectId | null;
    organizationId: string;
    passwordHash: string;
  }): Promise<UserDocument> {
    await this.assertEmailAvailable(input.email);
    return this.usersRepository.create({
      name: input.name,
      email: input.email.toLowerCase(),
      passwordHash: input.passwordHash,
      role: input.role,
      customRoleId: input.customRoleId ?? null,
      organizationId: new Types.ObjectId(input.organizationId),
      mustChangePassword: true,
    });
  }

  async setName(id: string, name: string): Promise<void> {
    await this.usersRepository.updateById(id, { name });
  }

  async isEmailRegistered(email: string): Promise<boolean> {
    return !!(await this.usersRepository.findByEmail(email));
  }

  async getWorkload(userId: string, organizationId: string): Promise<UserWorkload> {
    const user = await this.findByIdInOrgOrThrow(userId, organizationId);
    const [facetResult] = await this.taskModel.aggregate([
      { $match: { assignee: new Types.ObjectId(userId), deletedAt: null } },
      {
        $facet: {
          byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
          total: [{ $count: 'count' }],
          done: [{ $match: { statusCategory: StatusCategory.DONE } }, { $count: 'count' }],
          overdue: [
            {
              $match: {
                dueDate: { $lt: new Date() },
                statusCategory: { $ne: StatusCategory.DONE },
              },
            },
            { $count: 'count' },
          ],
        },
      },
    ]);

    // todo/inProgress/review stay literal-status-name based (an assignee's tasks can span
    // projects with different custom workflows, and this per-user breakdown's fixed 4 buckets
    // aren't extended to enumerate every workflow's statuses - see Phase 2's "My Tasks" scope
    // note). done/overdue/completionRate use statusCategory so they stay correct regardless.
    const byStatus = (status: TaskStatus): number =>
      facetResult.byStatus.find((b: { _id: string }) => b._id === status)?.count ?? 0;
    const total = facetResult.total[0]?.count ?? 0;
    const done = facetResult.done[0]?.count ?? 0;

    return {
      userId: user.id,
      name: user.name,
      total,
      todo: byStatus(TaskStatus.TODO),
      inProgress: byStatus(TaskStatus.IN_PROGRESS),
      review: byStatus(TaskStatus.REVIEW),
      done,
      overdue: facetResult.overdue[0]?.count ?? 0,
      completionRate: total > 0 ? Math.round((done / total) * 100) : 0,
    };
  }

  async hashPassword(plain: string): Promise<string> {
    const rounds = this.configService.get('bcryptSaltRounds', { infer: true });
    return bcrypt.hash(plain, rounds);
  }

  private async assertEmailAvailable(email: string, excludeId?: string): Promise<void> {
    const existing = await this.usersRepository.findByEmail(email);
    if (existing && existing.id !== excludeId) {
      throw new ConflictException('Email is already registered');
    }
  }
}
