import type { PgBoss } from "pg-boss";
import type { AppDatabase } from "@/types/index.js";
import type { ISMSService } from "@/services/sms.service.js";
import type { IPushService } from "@/services/push.service.js";
import type { Logger } from "@/types/logger.js";

export const QUEUE = {
  NOTIFICATION_BATCH: "notification/batch",
  NOTIFICATION_BATCH_DLQ: "notification/batch/dlq",
  NOTIFICATION_DELIVER: "notification/deliver",
  NOTIFICATION_DELIVER_DLQ: "notification/deliver/dlq",
  INVITATION_SEND: "invitation/send",
  INVITATION_SEND_DLQ: "invitation/send/dlq",
  DAILY_ITINERARIES: "daily-itineraries",
  DAILY_ITINERARIES_DLQ: "daily-itineraries/dlq",
  PUSH_DELIVER: "push/deliver",
  PUSH_DELIVER_DLQ: "push/deliver/dlq",
  PHOTO_PROCESSING: "photo/process",
  PHOTO_PROCESSING_DLQ: "photo/process/dlq",
  RATE_LIMIT_CLEANUP: "rate-limit/cleanup",
  AUTH_ATTEMPTS_CLEANUP: "auth-attempts/cleanup",
  TOKEN_BLACKLIST_CLEANUP: "token-blacklist/cleanup",
  PLACE_PHOTOS_PURGE: "place-photos/cleanup",
  PLACE_CACHE_PURGE: "place-cache/cleanup",
  MCP_PROPOSALS_PURGE: "mcp-proposals/cleanup",
} as const;

export interface NotificationBatchPayload {
  tripId: string;
  type: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  excludeUserId?: string;
  /**
   * Who triggered the fan-out. Carried separately from `excludeUserId` —
   * today they always hold the same id, but only this one answers "is this
   * recipient blocked by the person who caused this?", and it is optional so
   * a job enqueued before this field existed still fans out as it used to.
   */
  actorUserId?: string;
}

export interface NotificationDeliverPayload {
  phoneNumber: string;
  message: string;
}

export interface InvitationSendPayload {
  phoneNumber: string;
  message: string;
}

export interface PushDeliverPayload {
  userId: string;
  notificationId?: string;
  title: string;
  body: string;
  url: string;
  tag: string;
}

export interface PhotoProcessingPayload {
  photoId: string;
  tripId: string;
  rawKey: string;
}

export interface WorkerDeps {
  db: AppDatabase;
  boss: PgBoss;
  smsService: ISMSService;
  pushService: IPushService;
  logger: Logger;
}
