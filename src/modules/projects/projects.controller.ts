import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ParseObjectIdPipe } from '../../common/pipes/parse-object-id.pipe';
import { ORG_ROLES, Role } from '../../common/enums/role.enum';
import { requireOrgId } from '../../common/utils/auth-user.util';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditAction } from '../audit-log/schemas/audit-log-entry.schema';
import { CustomRolePermissionsDto } from '../custom-roles/dto/custom-role.dto';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { ProjectsService } from './projects.service';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { UpdateProjectStatusDto } from './dto/update-project-status.dto';
import { ListProjectsDto } from './dto/list-projects.dto';
import { AddMembersDto } from './dto/add-members.dto';
import { PutWorkflowDto } from './dto/put-workflow.dto';
import { PatchMemberPermissionsDto } from './dto/patch-member-permissions.dto';
import { PutComponentsDto } from './dto/put-components.dto';
import { PatchComponentLeadDto } from './dto/patch-component-lead.dto';
import { PatchDefaultApproversDto } from './dto/patch-default-approvers.dto';
import { PutCustomFieldsDto } from './dto/put-custom-fields.dto';
import { PutCustomFieldOverrideDto } from './dto/put-custom-field-override.dto';
import { PutAutomationRulesDto } from './dto/put-automation-rules.dto';
import { PutNotificationSchemeDto } from './dto/put-notification-scheme.dto';
import { PutSlaPolicyDto } from './dto/put-sla-policy.dto';
import { PatchPermissionSchemeDto } from './dto/patch-permission-scheme.dto';
import { PatchSecuritySchemeDto } from './dto/patch-security-scheme.dto';
import { PatchFieldPermissionSchemeDto } from './dto/patch-field-permission-scheme.dto';
import { SetRoleAssignmentDto } from './dto/set-role-assignment.dto';
import { PutIssueTypesDto } from './dto/put-issue-types.dto';

@ApiTags('projects')
@ApiBearerAuth()
@Controller('projects')
export class ProjectsController {
  constructor(
    private readonly projectsService: ProjectsService,
    private readonly auditLogService: AuditLogService,
  ) {}

  private auditRoleOverride(
    user: AuthenticatedUser,
    projectId: string,
    roleName: string,
    change: 'set' | 'reset',
  ) {
    return this.auditLogService.record({
      organizationId: requireOrgId(user),
      actorId: user.id,
      action: AuditAction.PROJECT_ROLE_PERMISSIONS_CHANGED,
      targetType: 'Project',
      targetId: projectId,
      targetLabel: roleName,
      metadata: { role: roleName, change },
    });
  }

  @Post()
  @Roles(Role.ADMIN, Role.MANAGER)
  @ApiOperation({ summary: 'Create a project' })
  async create(@Body() dto: CreateProjectDto, @CurrentUser() user: AuthenticatedUser) {
    return this.projectsService.create(dto, user);
  }

  @Get()
  @ApiOperation({ summary: 'List projects (auto-scoped by role)' })
  async list(@Query() query: ListProjectsDto, @CurrentUser() user: AuthenticatedUser) {
    return this.projectsService.paginate(query, user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single project' })
  async findOne(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.findOneScoped(id, user);
  }

  @Patch(':id')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: 'Update project fields' })
  async update(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: UpdateProjectDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.update(id, dto, user);
  }

  @Patch(':id/status')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: 'Transition project status' })
  async updateStatus(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: UpdateProjectStatusDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.updateStatus(id, dto.status, user);
  }

  @Delete(':id')
  @Roles(Role.ADMIN, Role.MANAGER)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Soft-delete a project (cascades to tasks/comments)' })
  async remove(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.projectsService.softDelete(id, user);
  }

  @Post(':id/archive')
  @Roles(...ORG_ROLES)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Archive a project - hidden by default and read-only (Module 8)' })
  async archive(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.archive(id, user);
  }

  @Post(':id/unarchive')
  @Roles(...ORG_ROLES)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Restore an archived project (Module 8)' })
  async unarchive(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.unarchive(id, user);
  }

  @Get(':id/members')
  @ApiOperation({ summary: 'List project members (paginated)' })
  async listMembers(
    @Param('id', ParseObjectIdPipe) id: string,
    @Query() query: PaginationQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.listMembers(id, query, user);
  }

  @Get(':id/role-permissions')
  @ApiOperation({
    summary: "Each role's permissions in this project (defaults + this project's override)",
  })
  async listRolePermissions(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.listRolePermissions(id, user);
  }

  @Put(':id/role-permissions/:roleId')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: "Override one role's permissions in this project only (Admin only)" })
  async setRolePermissionOverride(
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('roleId', ParseObjectIdPipe) roleId: string,
    @Body() dto: CustomRolePermissionsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const result = await this.projectsService.setRolePermissionOverride(id, roleId, dto, user);
    await this.auditRoleOverride(user, id, result.roleName, 'set');
    return result.rows;
  }

  @Delete(':id/role-permissions/:roleId')
  @Roles(Role.ADMIN)
  @ApiOperation({
    summary: "Back to the role's organization defaults in this project (Admin only)",
  })
  async resetRolePermissionOverride(
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('roleId', ParseObjectIdPipe) roleId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const result = await this.projectsService.setRolePermissionOverride(id, roleId, null, user);
    await this.auditRoleOverride(user, id, result.roleName, 'reset');
    return result.rows;
  }

  @Get(':id/member-candidates')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: 'Active Developers/Managers who are not yet members of this project' })
  async listMemberCandidates(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.listMemberCandidates(id, user);
  }

  @Post(':id/members')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: 'Add members (active Developers or Managers, idempotent)' })
  async addMembers(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: AddMembersDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.addMembers(id, dto.userIds, user);
  }

  @Delete(':id/members/:userId')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: 'Remove a member (409 if they have open tasks and no reassignTo)' })
  async removeMember(
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('userId', ParseObjectIdPipe) userId: string,
    @Query('reassignTo') reassignTo: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.removeMember(id, userId, reassignTo, user);
  }

  @Patch(':id/members/:userId/permissions')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Grant/revoke a member's per-project task/sprint capabilities" })
  async setMemberPermissions(
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('userId', ParseObjectIdPipe) userId: string,
    @Body() dto: PatchMemberPermissionsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.setMemberPermissions(id, userId, dto, user);
  }

  // GET :id/tasks is served by TasksModule's ProjectTasksController (gap-closure), so the
  // project's own list/board applies issue security levels and field-level redaction.

  @Get(':id/stats')
  @ApiOperation({ summary: 'Per-project task aggregation for the detail page' })
  async stats(@Param('id', ParseObjectIdPipe) id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.projectsService.statsForProject(id, user);
  }

  @Get(':id/reports/epic-progress')
  @ApiOperation({ summary: 'Every Epic in this project with its linked-issue completion %' })
  async epicProgressReport(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.epicProgressReport(id, user);
  }

  @Get(':id/reports/cfd')
  @ApiOperation({ summary: 'Cumulative Flow Diagram: task counts per status category, per day' })
  async cfdReport(
    @Param('id', ParseObjectIdPipe) id: string,
    @Query('days') days: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.cfdReport(id, days ? Number(days) : 30, user);
  }

  @Get(':id/reports/cycle-time')
  @ApiOperation({ summary: 'Control Chart: per-issue lead time and cycle time' })
  async cycleTimeReport(
    @Param('id', ParseObjectIdPipe) id: string,
    @Query('days') days: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.cycleTimeReport(id, days ? Number(days) : 90, user);
  }

  @Get(':id/tasks/suggested-fields')
  @ApiOperation({
    summary: "Suggested assignee/labels for a new issue, based on this project's existing issues",
  })
  async suggestedTaskFields(
    @Param('id', ParseObjectIdPipe) id: string,
    @Query('issueType') issueType: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.suggestedTaskFields(id, issueType, user);
  }

  @Get(':id/activity')
  @ApiOperation({ summary: 'Paginated audit trail for a project' })
  async activity(
    @Param('id', ParseObjectIdPipe) id: string,
    @Query() query: PaginationQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.listActivity(id, query.page, query.limit, user);
  }

  @Get(':id/workflow')
  @ApiOperation({ summary: "The project's effective workflow (custom, or the system default)" })
  @ApiQuery({
    name: 'issueType',
    required: false,
    description: "Get this specific issue type's workflow override, if configured",
  })
  async getWorkflow(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('issueType') issueType?: string,
  ) {
    return this.projectsService.getWorkflow(id, user, issueType);
  }

  @Put(':id/workflow')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Set/replace this project's custom workflow" })
  @ApiQuery({
    name: 'issueType',
    required: false,
    description: "Set this specific issue type's workflow override instead of the project default",
  })
  async updateWorkflow(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PutWorkflowDto,
    @CurrentUser() user: AuthenticatedUser,
    @Query('issueType') issueType?: string,
  ) {
    return this.projectsService.updateWorkflow(id, dto, user, issueType);
  }

  @Delete(':id/workflow')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: 'Reset this project (or one issue type) to its fallback workflow' })
  @ApiQuery({
    name: 'issueType',
    required: false,
    description:
      "Remove this specific issue type's override instead of resetting the project default",
  })
  async resetWorkflow(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('issueType') issueType?: string,
  ) {
    return this.projectsService.resetWorkflow(id, user, issueType);
  }

  @Get(':id/labels')
  @ApiOperation({ summary: 'Distinct labels already in use on this project (for autocomplete)' })
  async listLabels(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.listLabels(id, user);
  }

  @Put(':id/components')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Set/replace this project's component list" })
  async updateComponents(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PutComponentsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.updateComponents(id, dto, user);
  }

  @Patch(':id/components/lead')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Assign or clear one component's lead (Module 6 gap-closure)" })
  async updateComponentLead(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PatchComponentLeadDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.updateComponentLead(id, dto, user);
  }

  @Patch(':id/default-approvers')
  @Roles(...ORG_ROLES)
  @ApiOperation({
    summary:
      "Set/replace the project's default approver grant for Approval Workflows (Module 6 gap-closure)",
  })
  async updateDefaultApprovers(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PatchDefaultApproversDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.updateDefaultApprovers(id, dto, user);
  }

  @Put(':id/issue-types')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Set/replace this project's issue types" })
  async updateIssueTypes(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PutIssueTypesDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.updateIssueTypes(id, dto, user);
  }

  @Put(':id/custom-fields')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Set/replace this project's custom field definitions" })
  async updateCustomFields(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PutCustomFieldsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.updateCustomFields(id, dto, user);
  }

  @Get(':id/custom-fields/effective')
  @ApiOperation({
    summary: "The project's effective custom fields, optionally scoped to one issue type",
  })
  @ApiQuery({
    name: 'issueType',
    required: false,
    description: "Apply this issue type's hidden/required overrides, if any are configured",
  })
  async getEffectiveCustomFields(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('issueType') issueType?: string,
  ) {
    return this.projectsService.getEffectiveCustomFields(id, user, issueType);
  }

  @Get(':id/custom-field-overrides')
  @ApiOperation({ summary: "One issue type's custom field hidden/required override" })
  @ApiQuery({ name: 'issueType', required: true })
  async getCustomFieldOverride(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('issueType') issueType: string,
  ) {
    return this.projectsService.getCustomFieldOverride(id, user, issueType);
  }

  @Put(':id/custom-field-overrides')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Set/replace one issue type's custom field hidden/required override" })
  @ApiQuery({ name: 'issueType', required: true })
  async updateCustomFieldOverride(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PutCustomFieldOverrideDto,
    @CurrentUser() user: AuthenticatedUser,
    @Query('issueType') issueType: string,
  ) {
    return this.projectsService.updateCustomFieldOverride(id, dto, user, issueType);
  }

  @Delete(':id/custom-field-overrides')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Remove one issue type's custom field override" })
  @ApiQuery({ name: 'issueType', required: true })
  async resetCustomFieldOverride(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('issueType') issueType: string,
  ) {
    return this.projectsService.resetCustomFieldOverride(id, user, issueType);
  }

  @Put(':id/automation-rules')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Set/replace this project's automation rules" })
  async updateAutomationRules(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PutAutomationRulesDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.updateAutomationRules(id, dto, user);
  }

  @Put(':id/notification-scheme')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Set/replace this project's notification scheme" })
  async updateNotificationScheme(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PutNotificationSchemeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.updateNotificationScheme(id, dto, user);
  }

  @Get(':id/sla-policy')
  @ApiOperation({ summary: "The project's effective SLA resolution-time targets" })
  async getSlaPolicy(
    @Param('id', ParseObjectIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.getSlaPolicy(id, user);
  }

  @Put(':id/sla-policy')
  @Roles(...ORG_ROLES)
  @ApiOperation({ summary: "Set/replace this project's SLA policy (empty resets to the default)" })
  async updateSlaPolicy(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PutSlaPolicyDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.updateSlaPolicy(id, dto, user);
  }

  @Patch(':id/permission-scheme')
  @Roles(Role.ADMIN, Role.MANAGER)
  @ApiOperation({ summary: 'Assign (or, with null, unassign) a permission scheme to this project' })
  async assignPermissionScheme(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PatchPermissionSchemeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.assignPermissionScheme(id, dto, user);
  }

  @Patch(':id/security-scheme')
  @Roles(Role.ADMIN, Role.MANAGER)
  @ApiOperation({
    summary: 'Assign (or, with null, unassign) an issue security scheme to this project (Module 6)',
  })
  async assignSecurityScheme(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PatchSecuritySchemeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.assignSecurityScheme(id, dto, user);
  }

  @Patch(':id/field-permission-scheme')
  @Roles(Role.ADMIN, Role.MANAGER)
  @ApiOperation({
    summary:
      'Assign (or, with null, unassign) a field-level view/edit permission scheme to this project (Module 12)',
  })
  async assignFieldPermissionScheme(
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: PatchFieldPermissionSchemeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.assignFieldPermissionScheme(id, dto, user);
  }

  @Patch(':id/role-assignments/:projectRoleId')
  @Roles(Role.ADMIN, Role.MANAGER)
  @ApiOperation({
    summary: "Replace a Project Role's userIds/teamIds on this project (Module 6)",
  })
  async setRoleAssignment(
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('projectRoleId', ParseObjectIdPipe) projectRoleId: string,
    @Body() dto: SetRoleAssignmentDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.projectsService.setRoleAssignment(id, projectRoleId, dto, user);
  }
}
