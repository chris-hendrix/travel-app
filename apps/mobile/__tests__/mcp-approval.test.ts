import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = new Map<string, string>();
vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.stubGlobal("sessionStorage", {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
});

import {
  afterSignInDestination,
  clearPendingMcpApproval,
  getPendingMcpApproval,
  setPendingMcpApproval,
} from "@/lib/mcp-approval";

describe("MCP approval sign-in return", () => {
  beforeEach(() => {
    storage.clear();
  });

  it("returns to the same approval ID after SMS sign-in", () => {
    setPendingMcpApproval("11111111-1111-4111-8111-111111111111");

    expect(afterSignInDestination("/trips")).toEqual({
      pathname: "/mcp/approval",
      params: { id: "11111111-1111-4111-8111-111111111111" },
    });
  });

  it("finishes a required profile before returning to the approval", () => {
    setPendingMcpApproval("22222222-2222-4222-8222-222222222222");

    expect(afterSignInDestination("/complete-profile")).toBe("/complete-profile");
    expect(getPendingMcpApproval()).toBe("22222222-2222-4222-8222-222222222222");
    expect(afterSignInDestination("/trips")).toEqual({
      pathname: "/mcp/approval",
      params: { id: "22222222-2222-4222-8222-222222222222" },
    });
  });

  it("uses the ordinary auth destination after the pending ID is cleared", () => {
    setPendingMcpApproval("33333333-3333-4333-8333-333333333333");
    clearPendingMcpApproval();

    expect(afterSignInDestination("/trips")).toBe("/trips");
    expect(afterSignInDestination("/complete-profile")).toBe("/complete-profile");
  });
});
