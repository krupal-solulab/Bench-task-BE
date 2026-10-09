import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type NotificationDocument = HydratedDocument<Notification>;

export enum NotificationType {
  TASK_ASSIGNED = 'TaskAssigned',
  STATUS_CHANGED = 'StatusChanged',
  COMMENT_ADDED = 'CommentAdded',
  DUE_SOON = 'DueSoon',
  // Sent by an automation rule's NotifyRole post-function action (Workflow Engine v2).
  AUTOMATION = 'Automation',
  // Sent by a project's admin-configured Notification Scheme (Notification Schemes v2) - kept
  // distinct from AUTOMATION so the notification list/mute UI can tell "someone's automation
  // rule pinged me" apart from "my project's notification scheme pinged me".
  SCHEME = 'Scheme',
  // Module 7: someone @mentioned this user in a comment.
  MENTIONED = 'Mentioned',
  // Module 7: an event on a task this user is watching (but isn't the assignee for - the
  // assignee already gets their own TASK_ASSIGNED/STATUS_CHANGED/COMMENT_ADDED notification, so
  // this is scoped to watchers who aren't also the assignee, to avoid a duplicate).
  WATCHED_TASK_UPDATED = 'WatchedTaskUpdated',
  // Module 12's Approval Workflows: sent to eligible approvers when a transition needs their
  // sign-off, and to the original requester once it's been granted or rejected.
  APPROVAL_REQUESTED = 'ApprovalRequested',
  APPROVAL_DECIDED = 'ApprovalDecided',
  // Sent to whoever invited someone to a project, once the invitee accepts.
  INVITE_ACCEPTED = 'InviteAccepted',
}

export const NOTIFICATION_TYPES = Object.values(NotificationType);

@Schema({
  timestamps: { createdAt: true, updatedAt: false },
  toJSON: {
    virtuals: true,
    // Mongoose's transform typings don't carry the schema's field shape through; `any` is the
    // documented escape hatch for this callback.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    transform: (_doc: unknown, ret: any) => {
      ret.id = ret._id.toString();
      ret.read = !!ret.readAt;
      delete ret._id;
      delete ret.__v;
      return ret;
    },
  },
})
export class Notification {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  recipient!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Organization', required: true })
  organizationId!: Types.ObjectId;

  @Prop({ type: String, enum: NotificationType, required: true })
  type!: NotificationType;

  @Prop({ required: true, maxlength: 200 })
  title!: string;

  @Prop({ required: true, maxlength: 500 })
  message!: string;

  @Prop({ type: Types.ObjectId, ref: 'Task', default: null })
  taskId!: Types.ObjectId | null;

  @Prop({ type: Types.ObjectId, ref: 'Project', default: null })
  projectId!: Types.ObjectId | null;

  // null = unread. Set once, to the time it was marked read.
  @Prop({ type: Date, default: null })
  readAt!: Date | null;

  createdAt!: Date;
}

export const NotificationSchema = SchemaFactory.createForClass(Notification);

NotificationSchema.index({ recipient: 1, createdAt: -1 });
NotificationSchema.index({ recipient: 1, readAt: 1 });
