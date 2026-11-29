/** Completed MCP approvals remain replayable briefly after the browser link expires. */
export const MCP_APPROVAL_REPLAY_DAYS = 7;

export function mcpApprovalReplayCutoff(now = new Date()): Date {
  return new Date(now.getTime() - MCP_APPROVAL_REPLAY_DAYS * 86_400_000);
}

/** Keep durable replay data to identifiers and aggregate counts only. */
export function minimalMcpOutcome(kind: string, outcome: Record<string, unknown>): Record<string, unknown> {
  if (kind === "cancel_trip") return { tripId: outcome.tripId, cancelled: outcome.cancelled === true };
  if (kind === "import_event" || kind === "import_stay" || kind === "import_travel") {
    const key = kind === "import_event" ? "event" : kind === "import_stay" ? "stay" : "travel";
    const record = outcome[key];
    return { [key]: { id: record && typeof record === "object" ? (record as { id?: unknown }).id : undefined } };
  }
  if (kind === "invite") {
    const invitations = Array.isArray(outcome.invitations)
      ? outcome.invitations.flatMap((item) => item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string" ? [{ id: (item as { id: string }).id }] : [])
      : [];
    return {
      invitations,
      addedMemberCount: typeof outcome.addedMemberCount === "number"
        ? outcome.addedMemberCount
        : Array.isArray(outcome.addedMembers) ? outcome.addedMembers.length : 0,
      skippedCount: typeof outcome.skippedCount === "number" ? outcome.skippedCount : 0,
    };
  }
  return {};
}
