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
import { requestCode, verifyCode } from "@/lib/queries/auth";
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

describe("unified reviewer sign-in", () => {
  it("opts into server-selected password verification from phone entry", async () => {
    mockedApiFetch.mockResolvedValue({
      success: true,
      message: "Continue with your demo password.",
      nextStep: "demo_password",
    });

    const result = await requestCode({
      phoneNumber: "+12145550100",
      smsConsent: false,
      includeNextStep: true,
    });

    const [url, init] = mockedApiFetch.mock.calls[0] as [
      string,
      NonNullable<Parameters<typeof fetch>[1]> | undefined,
    ];
    expect(url).toBe("/auth/request-code");
    expect(JSON.parse(String(init?.body))).toEqual({
      phoneNumber: "+12145550100",
      smsConsent: false,
      includeNextStep: true,
    });
    expect(result.nextStep).toBe("demo_password");
  });

  it("keeps an SMS resend on the legacy SMS-only request contract", async () => {
    mockedApiFetch.mockResolvedValue({
      success: true,
      message: "Verification code sent",
    });

    await requestCode({ phoneNumber: "+12145550123", smsConsent: true });

    const [url, init] = mockedApiFetch.mock.calls[0] as [
      string,
      NonNullable<Parameters<typeof fetch>[1]> | undefined,
    ];
    expect(url).toBe("/auth/request-code");
    expect(JSON.parse(String(init?.body))).toEqual({
      phoneNumber: "+12145550123",
      smsConsent: true,
    });
  });

  it("verifies the password through the existing endpoint and stores the normal app token", async () => {
    const password = "a".repeat(43);
    mockedApiFetch.mockResolvedValue(demoBody());

    const result = await verifyCode({
      phoneNumber: "+12145550100",
      code: password,
      smsConsent: false,
    });

    const [url, init] = mockedApiFetch.mock.calls[0] as [
      string,
      NonNullable<Parameters<typeof fetch>[1]> | undefined,
    ];
    expect(url).toBe("/auth/verify-code");
    expect(JSON.parse(String(init?.body))).toEqual({
      phoneNumber: "+12145550100",
      code: password,
      smsConsent: false,
    });
    expect(mockedSetToken).toHaveBeenCalledWith("ordinary-app-jwt");
    expect(result).toMatchObject({
      user: { id: "10000000-0000-4000-8000-000000000001" },
      requiresProfile: false,
    });
  });

  it("rejects malformed passwords before making a request", async () => {
    await expect(
      verifyCode({
        phoneNumber: "+12145550100",
        code: "short",
        smsConsent: false,
      }),
    ).rejects.toThrow("Enter the private demo password.");
    expect(mockedApiFetch).not.toHaveBeenCalled();
    expect(mockedSetToken).not.toHaveBeenCalled();
  });

  it("keeps one verification form and removes the old demo route", () => {
    const login = source("app/login.tsx");
    const verify = source("app/verify.tsx");
    const design = source("app/design/index.tsx");
    const authStore = source("lib/authStore.tsx");

    expect(fs.existsSync(path.join(mobileDir, "app/demo-sign-in.tsx"))).toBe(false);
    expect(login).not.toContain("/demo-sign-in");
    expect(design).not.toContain('href="/demo-sign-in"');
    expect(verify).toContain('label={demoPasswordMode ? "Demo password" : "Code"}');
    expect(verify).toContain("secureTextEntry={demoPasswordMode}");
    expect(verify).toContain('label="Use a different number"');
    expect(verify).toContain("await resendCode(pendingPhone)");
    expect(authStore).toMatch(
      /requestAuthCode\(\{\s*phoneNumber,\s*smsConsent: true,?\s*\}\)/,
    );
  });
});
