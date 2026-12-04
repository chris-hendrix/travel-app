import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, apiFetch: vi.fn() };
});
vi.mock("@/lib/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/session")>();
  return { ...actual, setToken: vi.fn() };
});

import { apiFetch } from "@/lib/api";
import { demoSignIn } from "@/lib/queries/auth";
import { setToken } from "@/lib/session";

const mobileDir = path.resolve(__dirname, "..");
const source = (rel: string) => fs.readFileSync(path.join(mobileDir, rel), "utf8");
const mockedApiFetch = vi.mocked(apiFetch);
const mockedSetToken = vi.mocked(setToken);

function demoBody() {
  return {
    success: true as const,
    user: {
      id: "10000000-0000-4000-8000-000000000001",
      phoneNumber: "+12145550100",
      displayName: "Journiful Demo",
      profilePhotoUrl: null,
      timezone: "America/New_York",
      handles: null,
      temperatureUnit: null,
      smsConsentAt: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    },
    token: "ordinary-app-jwt",
    requiresProfile: false,
  };
}

beforeEach(() => {
  mockedApiFetch.mockReset();
  mockedSetToken.mockReset();
});

describe("demoSignIn", () => {
  it("uses the existing auth endpoint and stores the normal app token", async () => {
    const password = "a".repeat(43);
    mockedApiFetch.mockResolvedValue(demoBody());

    const result = await demoSignIn(password);

    expect(mockedApiFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockedApiFetch.mock.calls[0] as [
      string,
      NonNullable<Parameters<typeof fetch>[1]> | undefined,
    ];
    expect(url).toBe("/auth/verify-code");
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(init?.body))).toEqual({
      phoneNumber: "+12145550100",
      code: password,
      smsConsent: false,
    });
    expect(mockedSetToken).toHaveBeenCalledWith("ordinary-app-jwt");
    expect(result).toMatchObject({ user: { id: "10000000-0000-4000-8000-000000000001" }, requiresProfile: false });
  });

  it("rejects malformed credentials before making a request", async () => {
    await expect(demoSignIn("short")).rejects.toThrow("Enter the private demo password.");
    expect(mockedApiFetch).not.toHaveBeenCalled();
    expect(mockedSetToken).not.toHaveBeenCalled();
  });
});

describe("demo sign-in wiring", () => {
  it("uses the standard auth store session transition and keeps the SMS page separate", () => {
    const store = source("lib/authStore.tsx");
    const page = source("app/demo-sign-in.tsx");
    const login = source("app/login.tsx");
    const design = source("app/design/index.tsx");

    expect(store).toContain("demoSignIn as demoSignInApi");
    expect(store).toContain("resetCacheForNewSession(queryClient);");
    expect(store).toContain("await adoptIdentity();");
    expect(page).toContain('href="/login"');
    expect(page).toContain("secureTextEntry");
    expect(page).toContain("demoSignIn(password)");
    expect(login).toContain('href="/demo-sign-in"');
    expect(design).toContain('href="/demo-sign-in"');
    expect(design).toContain("secureTextEntry?");
  });
});
