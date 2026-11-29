import { Platform } from "react-native";

const KEY = "journiful.pendingMcpApproval";

/** Keep only the opaque approval ID in this tab while the user signs in. */
export function setPendingMcpApproval(id: string): void {
  if (Platform.OS !== "web") return;
  try { sessionStorage.setItem(KEY, id); } catch { /* Web storage can be disabled. */ }
}

export function getPendingMcpApproval(): string | null {
  if (Platform.OS !== "web") return null;
  try { return sessionStorage.getItem(KEY); } catch { return null; }
}

export function clearPendingMcpApproval(): void {
  if (Platform.OS !== "web") return;
  try { sessionStorage.removeItem(KEY); } catch { /* Nothing to clear. */ }
}

export type SignInDestination =
  | "/trips"
  | "/complete-profile"
  | { pathname: "/mcp/approval"; params: { id: string } };

export function afterSignInDestination(fallback: "/trips" | "/complete-profile"): SignInDestination {
  if (fallback === "/complete-profile") return fallback;
  const id = getPendingMcpApproval();
  return id ? { pathname: "/mcp/approval", params: { id } } : fallback;
}
