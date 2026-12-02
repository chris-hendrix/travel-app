import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ reviewerApiFetch: vi.fn() }));

import { reviewerApiFetch } from "@/lib/api";
import {
  createReviewerSession,
  reviewerApprovalOptions,
  reviewerDecisionOptions,
  reviewerTripOptions,
  reviewerTripsOptions,
  startReviewerSession,
} from "@/lib/queries/reviewer-demo";

const mockReviewerApiFetch = vi.mocked(reviewerApiFetch);

describe("reviewer demo queries", () => {
  beforeEach(() => mockReviewerApiFetch.mockReset());

  it("loads only the linked reviewer trip through the cookie client", async () => {
    mockReviewerApiFetch.mockResolvedValue({ success: true, trip: { id: "trip-1" } } as never);
    const options = reviewerTripOptions("trip-1");
    await options.queryFn!({ queryKey: options.queryKey } as never);
    expect(mockReviewerApiFetch).toHaveBeenCalledWith("/mcp/reviewer/trips/trip-1");
  });

  it("loads the demo trip list and a specific approval through the cookie client", async () => {
    mockReviewerApiFetch
      .mockResolvedValueOnce({ success: true, trips: [] } as never)
      .mockResolvedValueOnce({ success: true, proposal: { id: "approval-1" } } as never);
    const trips = reviewerTripsOptions();
    await trips.queryFn!({ queryKey: trips.queryKey } as never);
    const approval = reviewerApprovalOptions("approval-1");
    await approval.queryFn!({ queryKey: approval.queryKey } as never);
    expect(mockReviewerApiFetch.mock.calls.map(([path]) => path)).toEqual([
      "/mcp/reviewer/trips",
      "/mcp/reviewer/approvals/approval-1",
    ]);
  });

  it("starts a server-owned return state and submits password plus state", async () => {
    mockReviewerApiFetch
      .mockResolvedValueOnce({ success: true, state: "state-1", csrf: "csrf-1" } as never)
      .mockResolvedValueOnce({ success: true, returnTo: "/mcp/demo-trip?id=trip-1" } as never);
    await startReviewerSession("/mcp/demo-trip?id=trip-1");
    await createReviewerSession({ password: "private demo secret", state: "state-1", csrf: "csrf-1" });
    expect(mockReviewerApiFetch.mock.calls).toEqual([
      ["/mcp/reviewer/session/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ returnTo: "/mcp/demo-trip?id=trip-1" }),
      }],
      ["/mcp/reviewer/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "private demo secret", state: "state-1", csrf: "csrf-1" }),
      }],
    ]);
  });

  it("posts approval decisions through the cookie client with the approval CSRF header", async () => {
    mockReviewerApiFetch.mockResolvedValue({ success: true, status: "approved" } as never);
    const options = reviewerDecisionOptions("approval-1");
    await options.mutationFn!("approve", {} as never);
    expect(mockReviewerApiFetch).toHaveBeenCalledWith("/mcp/reviewer/approvals/approval-1/decision", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Journiful-Approval": "1" },
      body: JSON.stringify({ decision: "approve" }),
    });
  });
});
