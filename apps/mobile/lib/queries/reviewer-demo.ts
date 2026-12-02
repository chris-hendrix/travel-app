import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { reviewerApiFetch } from "@/lib/api";

export type ReviewerTripSummary = {
  id: string;
  name: string;
  destination: string;
  startDate: string | null;
  endDate: string | null;
  preferredTimezone: string | null;
  memberCount?: number;
};

export type ReviewerTrip = ReviewerTripSummary & {
  description?: string | null;
  events: Array<{
    id: string;
    name: string;
    startTime: string | null;
    endTime?: string | null;
    location?: string | null;
    eventType?: string | null;
  }>;
  accommodations: Array<{
    id: string;
    name: string;
    checkIn: string | null;
    checkOut: string | null;
    address?: string | null;
  }>;
  travel: Array<{
    id: string;
    travelType: string;
    departureTime?: string | null;
    arrivalTime?: string | null;
    departureLocation?: string | null;
    arrivalLocation?: string | null;
    transportMode?: string | null;
    flightNumber?: string | null;
  }>;
  savedPlaces: Array<{
    id: string;
    name: string;
    placeType?: string | null;
    address?: string | null;
  }>;
};

export type ReviewerApproval = {
  id: string;
  kind: string;
  status: "pending" | "approved" | "declined" | "completed" | "expired";
  summary: string;
  details: Record<string, unknown>;
  expiresAt: string;
};

export const reviewerDemoKeys = {
  trips: ["reviewer-demo", "trips"] as const,
  trip: (id: string) => ["reviewer-demo", "trip", id] as const,
  approval: (id: string) => ["reviewer-demo", "approval", id] as const,
};

export const reviewerTripsOptions = () => queryOptions({
  queryKey: reviewerDemoKeys.trips,
  queryFn: () => reviewerApiFetch<{ success: true; trips: ReviewerTripSummary[] }>("/mcp/reviewer/trips"),
});

export const reviewerTripOptions = (id: string) => queryOptions({
  queryKey: reviewerDemoKeys.trip(id),
  queryFn: () => reviewerApiFetch<{ success: true; trip: ReviewerTrip }>(`/mcp/reviewer/trips/${id}`),
});

export const reviewerApprovalOptions = (id: string) => queryOptions({
  queryKey: reviewerDemoKeys.approval(id),
  queryFn: () => reviewerApiFetch<{ success: true; proposal: ReviewerApproval }>(`/mcp/reviewer/approvals/${id}`),
});

export function startReviewerSession(returnTo: string) {
  return reviewerApiFetch<{ success: true; state: string; csrf: string }>("/mcp/reviewer/session/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ returnTo }),
  });
}

export function createReviewerSession(input: {
  password: string;
  state?: string;
  csrf?: string;
}) {
  return reviewerApiFetch<{ success: true; returnTo: string }>("/mcp/reviewer/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export const reviewerDecisionOptions = (id: string) => mutationOptions({
  mutationKey: reviewerDemoKeys.approval(id),
  mutationFn: (decision: "approve" | "decline") => reviewerApiFetch<{ success: true; status: "approved" | "declined" }>(
    `/mcp/reviewer/approvals/${id}/decision`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Journiful-Approval": "1",
      },
      body: JSON.stringify({ decision }),
    },
  ),
});
