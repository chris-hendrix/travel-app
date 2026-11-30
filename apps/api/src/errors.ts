import createError from "@fastify/error";

// Auth errors
export const UnauthorizedError = createError("UNAUTHORIZED", "%s", 401);
export const ProfileIncompleteError = createError(
  "PROFILE_INCOMPLETE",
  "%s",
  403,
);

// Trip errors
export const TripNotFoundError = createError(
  "NOT_FOUND",
  "Trip not found",
  404,
);
export const PermissionDeniedError = createError(
  "PERMISSION_DENIED",
  "%s",
  403,
);
export const MemberLimitExceededError = createError(
  "MEMBER_LIMIT_EXCEEDED",
  "%s",
  400,
);
export const CoOrganizerNotFoundError = createError(
  "CO_ORGANIZER_NOT_FOUND",
  "%s",
  400,
);
export const CannotRemoveCreatorError = createError(
  "CANNOT_REMOVE_CREATOR",
  "Cannot remove trip creator as co-organizer",
  400,
);
export const DuplicateMemberError = createError("DUPLICATE_MEMBER", "%s", 409);
export const GuestHasPaymentsError = createError(
  "GUEST_HAS_PAYMENTS",
  "%s",
  409,
);
export const CoOrganizerNotInTripError = createError(
  "CO_ORGANIZER_NOT_IN_TRIP",
  "Co-organizer not found in trip",
  404,
);

// Itinerary errors
export const EventNotFoundError = createError(
  "EVENT_NOT_FOUND",
  "Event not found",
  404,
);
export const AccommodationNotFoundError = createError(
  "ACCOMMODATION_NOT_FOUND",
  "Accommodation not found",
  404,
);
export const MemberTravelNotFoundError = createError(
  "MEMBER_TRAVEL_NOT_FOUND",
  "Member travel not found",
  404,
);
export const EventConflictError = createError("EVENT_CONFLICT", "%s", 409);
export const InvalidDateRangeError = createError(
  "INVALID_DATE_RANGE",
  "%s",
  400,
);
export const InvalidCursorError = createError("INVALID_CURSOR", "%s", 400);

// Upload errors
export const FileTooLargeError = createError("FILE_TOO_LARGE", "%s", 400);
export const InvalidFileTypeError = createError("INVALID_FILE_TYPE", "%s", 400);

// Photo errors
export const PhotoNotFoundError = createError(
  "PHOTO_NOT_FOUND",
  "Photo not found",
  404,
);
export const PhotoLimitExceededError = createError(
  "PHOTO_LIMIT_EXCEEDED",
  "%s",
  400,
);

// Invitation errors
export const InvitationNotFoundError = createError(
  "INVITATION_NOT_FOUND",
  "Invitation not found",
  404,
);
export const NotAMutualError = createError("NOT_A_MUTUAL", "%s", 403);
export const InvitationRateLimitError = createError(
  "INVITATION_RATE_LIMIT_EXCEEDED",
  "Invitation SMS limit exceeded. Try again later.",
  429,
);

// Member removal errors
export const MemberNotFoundError = createError(
  "MEMBER_NOT_FOUND",
  "Member not found",
  404,
);
export const MemberHasPaymentsError = createError(
  "MEMBER_HAS_PAYMENTS",
  "%s",
  409,
);
export const LastOrganizerError = createError(
  "LAST_ORGANIZER",
  "Cannot remove the last organizer of a trip",
  400,
);

// Member role errors
export const CannotDemoteCreatorError = createError(
  "CANNOT_DEMOTE_CREATOR",
  "Cannot change the role of the trip creator",
  400,
);
export const CannotModifyOwnRoleError = createError(
  "CANNOT_MODIFY_OWN_ROLE",
  "Cannot modify your own organizer role",
  400,
);

// Entity count limit errors
export const EventLimitExceededError = createError(
  "EVENT_LIMIT_EXCEEDED",
  "%s",
  400,
);
export const AccommodationLimitExceededError = createError(
  "ACCOMMODATION_LIMIT_EXCEEDED",
  "%s",
  400,
);
/**
 * Restoring would put a second live row on one member and direction.
 * The pair is the identity the whole feature assumes, and a soft-deleted
 * row can sit beside a live one because the create path only looks for a
 * live row — so this is where that contradiction has to be refused.
 */
export const MemberTravelConflictError = createError(
  "MEMBER_TRAVEL_CONFLICT",
  "This member already has live travel for that direction",
  409,
);
export const MemberTravelChangedError = createError(
  "MEMBER_TRAVEL_CHANGED",
  "This travel record changed after the review. Prepare a fresh proposal.",
  409,
);

// Saved place errors
// The duplicate code is the contract Task 5's routes surface: a member
// saving the same Google place twice answers 409 with this code.
export const SavedPlaceNotFoundError = createError(
  "SAVED_PLACE_NOT_FOUND",
  "Saved place not found",
  404,
);
export const SavedPlaceDuplicateError = createError(
  "SAVED_PLACE_DUPLICATE",
  "%s",
  409,
);

// Messaging errors
export const MessageNotFoundError = createError(
  "MESSAGE_NOT_FOUND",
  "Message not found",
  404,
);
export const MemberMutedError = createError(
  "MEMBER_MUTED",
  "You have been muted and cannot post messages",
  403,
);
export const MessageLimitExceededError = createError(
  "MESSAGE_LIMIT_EXCEEDED",
  "Maximum 100 messages per trip reached",
  409,
);
export const InvalidReplyTargetError = createError(
  "INVALID_REPLY_TARGET",
  "Can only reply to top-level messages",
  400,
);
export const PinOnReplyError = createError(
  "PIN_ON_REPLY",
  "Can only pin top-level messages",
  400,
);
export const AlreadyMutedError = createError(
  "ALREADY_MUTED",
  "Member is already muted",
  409,
);
export const NotMutedError = createError(
  "NOT_MUTED",
  "Member is not muted",
  404,
);
export const CannotMuteOrganizerError = createError(
  "CANNOT_MUTE_ORGANIZER",
  "Cannot mute an organizer",
  403,
);
export const DailyMessageLimitError = createError(
  "DAILY_MESSAGE_LIMIT",
  "Maximum 200 messages per day per trip reached",
  429,
);

// Notification errors
export const NotificationNotFoundError = createError(
  "NOTIFICATION_NOT_FOUND",
  "Notification not found",
  404,
);

// Payment errors
export const PaymentNotFoundError = createError(
  "PAYMENT_NOT_FOUND",
  "Payment not found",
  404,
);
export const PaymentMemberNotInTripError = createError(
  "PAYMENT_MEMBER_NOT_IN_TRIP",
  "%s",
  409,
);
export const DuplicateParticipantError = createError(
  "DUPLICATE_PARTICIPANT",
  "%s",
  400,
);
/**
 * A split that resolves to nobody cannot be created: a cost shared by nobody
 * is not a cost, and the ledger would credit the payer against no one. The
 * read path does not use this — it falls back to the payer alone
 * (`payment-split.ts`), because a roster that empties later must not take an
 * existing expense off the ledger.
 */
export const EmptySplitError = createError("EMPTY_SPLIT", "%s", 400);

// Account errors
export const UserNotFoundError = createError(
  "NOT_FOUND",
  "User not found",
  404,
);

// Admin errors
export const AdminNotFoundError = createError(
  "ADMIN_NOT_FOUND",
  "User not found",
  404,
);
export const AdminForbiddenError = createError("ADMIN_FORBIDDEN", "%s", 403);
export const AdminSelfActionError = createError(
  "ADMIN_SELF_ACTION",
  "%s",
  400,
);

// Moderation errors
export const CannotModerateSelfError = createError(
  "CANNOT_MODERATE_SELF",
  "%s",
  400,
);

// Generic
export const InvalidCodeError = createError("INVALID_CODE", "%s", 400);
export const AccountLockedError = createError("ACCOUNT_LOCKED", "%s", 429);
