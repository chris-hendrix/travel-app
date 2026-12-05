// Shared Zod validation schemas for the Journiful platform

import { z } from "zod";

// Phone number validation (canonical source)
export { phoneNumberSchema, PHONE_REGEX } from "./phone";

/**
 * Validates email addresses using Zod's built-in email validator
 */
export const emailSchema = z.string().email("Invalid email address");

/**
 * Validates UUID strings (v4 format)
 */
export const uuidSchema = z.string().uuid("Invalid UUID format");

// Re-export authentication schemas
export {
  requestCodeSchema,
  verifyCodeSchema,
  completeProfileSchema,
  userResponseSchema,
  requestCodeResponseSchema,
  requestCodeErrorResponseSchema,
  verifyCodeResponseSchema,
  completeProfileResponseSchema,
  getMeResponseSchema,
  logoutResponseSchema,
  type RequestCodeInput,
  type VerifyCodeInput,
  type CompleteProfileInput,
} from "./auth";

// Re-export trip schemas
export {
  createTripSchema,
  updateTripSchema,
  addCoOrganizerSchema,
  cursorPaginationSchema,
  successResponseSchema,
  tripListResponseSchema,
  tripDetailResponseSchema,
  tripResponseSchema,
  type CreateTripInput,
  type UpdateTripInput,
  type AddCoOrganizerInput,
  type CursorPaginationInput,
} from "./trip";

// Re-export event schemas
export {
  createEventSchema,
  updateEventSchema,
  eventListResponseSchema,
  eventResponseSchema,
  type CreateEventInput,
  type UpdateEventInput,
} from "./event";

// Re-export accommodation schemas
export {
  createAccommodationSchema,
  updateAccommodationSchema,
  accommodationListResponseSchema,
  accommodationResponseSchema,
  type CreateAccommodationInput,
  type UpdateAccommodationInput,
} from "./accommodation";

// Re-export member travel schemas
export {
  createMemberTravelSchema,
  updateMemberTravelSchema,
  memberTravelListResponseSchema,
  memberTravelResponseSchema,
  myTravelLocationsResponseSchema,
  type CreateMemberTravelInput,
  type UpdateMemberTravelInput,
  type MyTravelLocationsResponse,
} from "./member-travel";

// Re-export invitation schemas
export {
  createInvitationsSchema,
  updateRsvpSchema,
  updateMySettingsSchema,
  mySettingsResponseSchema,
  createInvitationsResponseSchema,
  getInvitationsResponseSchema,
  updateRsvpResponseSchema,
  getMembersResponseSchema,
  guestRsvpStatusEnum,
  createGuestSchema,
  updateGuestSchema,
  type CreateInvitationsInput,
  type UpdateRsvpInput,
  type UpdateMySettingsInput,
  type CreateGuestInput,
  type UpdateGuestInput,
} from "./invitation";

// Re-export member schemas
export { updateMemberRoleSchema, type UpdateMemberRoleInput } from "./member";

// Re-export user profile schemas
export {
  ALLOWED_HANDLE_PLATFORMS,
  type HandlePlatform,
  userHandlesSchema,
  updateProfileSchema,
  type UpdateProfileInput,
  deleteAccountSchema,
  deleteAccountResponseSchema,
  type DeleteAccountInput,
} from "./user";

// Re-export message schemas
export {
  createMessageSchema,
  updateMessageSchema,
  toggleReactionSchema,
  pinMessageSchema,
  messageListResponseSchema,
  messageCountResponseSchema,
  latestMessageResponseSchema,
  messageResponseSchema,
  toggleReactionResponseSchema,
  type CreateMessageInput,
  type UpdateMessageInput,
  type ToggleReactionInput,
  type PinMessageInput,
} from "./message";

// Re-export notification schemas
export {
  notificationPreferencesSchema,
  notificationListResponseSchema,
  unreadCountResponseSchema,
  notificationPreferencesResponseSchema,
  pushSubscribeSchema,
  pushUnsubscribeSchema,
  vapidPublicKeyResponseSchema,
  type NotificationPreferencesInput,
  type PushSubscribeInput,
  type PushUnsubscribeInput,
} from "./notification";

// Re-export calendar schemas
export {
  calendarTokenParamsSchema,
  calendarEnableResponseSchema,
  calendarExcludedSchema,
  calendarStatusResponseSchema,
  calendarSuccessResponseSchema,
  type CalendarTokenParams,
  type CalendarExcludedInput,
  type CalendarStatusResponse,
  type CalendarEnableResponse,
  type CalendarSuccessResponse,
} from "./calendar";

// Re-export weather schemas
export {
  dailyForecastSchema,
  hourlyForecastSchema,
  tripWeatherResponseSchema,
  type DailyForecastSchema,
  type HourlyForecastSchema,
  type TripWeatherResponseSchema,
} from "./weather";

// Re-export mutuals schemas
export {
  getMutualsQuerySchema,
  getMutualSuggestionsQuerySchema,
  getMutualsResponseSchema,
  type GetMutualsQueryInput,
  type GetMutualSuggestionsQueryInput,
  type GetMutualsResponse,
} from "./mutuals";

// Re-export photo schemas
export {
  updatePhotoCaptionSchema,
  type UpdatePhotoCaptionInput,
} from "./photo";

// Re-export flight schemas
export {
  flightLookupRequestSchema,
  flightLookupResultSchema,
  flightLookupResponseSchema,
  type FlightLookupRequest,
  type FlightLookupResult,
  type FlightLookupResponse,
} from "./flight";

// Re-export payment schemas
export {
  createPaymentSchema,
  updatePaymentSchema,
  paymentListResponseSchema,
  paymentResponseSchema,
  type CreatePaymentInput,
  type UpdatePaymentInput,
} from "./payment";

// Re-export balance schemas
export {
  balanceResponseSchema,
  myBalanceResponseSchema,
  type BalanceResponse,
  type MyBalanceResponse,
} from "./balance";
// Re-export link schemas
export {
  linkItemSchema,
  linksArraySchema,
  type LinkItemInput,
} from "./link";

// Re-export place schemas
export {
  placeProviderSchema,
  placePairSchema,
  placeBoxSchema,
  placePairFields,
  isCompletePlacePair,
  placePairIncompleteMessage,
  placeSummarySchema,
  cachedPlaceDetailsSchema,
  type PlaceProvider,
  type PlacePair,
  type PlaceBox,
} from "./place";

// Re-export saved-place schemas
export {
  createSavedPlaceSchema,
  updateSavedPlaceSchema,
  pinSavedPlaceSchema,
  savedPlaceEntitySchema,
  savedPlaceListResponseSchema,
  savedPlaceResponseSchema,
  type CreateSavedPlaceInput,
  type UpdateSavedPlaceInput,
  type PinSavedPlaceInput,
} from "./saved-place";

// Re-export moderation schemas. The reason vocabulary is defined once
// here; the mobile reason list re-exports it rather than redeclaring it.
export {
  REPORT_REASONS,
  type ReportReason,
  reportReasonSchema,
  blockUserSchema,
  unblockUserParamsSchema,
  reportUserSchema,
  userReportSchema,
  blockedUsersResponseSchema,
  type BlockUserInput,
  type UnblockUserParams,
  type ReportUserInput,
  type UserReportRow,
  type BlockedUsersResponse,
} from "./moderation";

// Re-export admin schemas
export {
  adminListUsersQuerySchema,
  adminUserIdParamsSchema,
  adminUpdateUserSchema,
  adminUserResponseSchema,
  adminUserDetailResponseSchema,
  adminUserListResponseSchema,
  adminSuccessResponseSchema,
  adminUpdateUserResponseSchema,
  adminImpersonateUserIdParamsSchema,
  adminImpersonateSchema,
  adminImpersonateResponseSchema,
  adminImpersonationTokenResponseSchema,
  adminMeContextSchema,
  type AdminListUsersQuery,
  type AdminUpdateUserInput,
  type AdminImpersonateInput,
} from "./admin";
