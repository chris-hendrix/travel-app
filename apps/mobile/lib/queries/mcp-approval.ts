import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

export type McpApproval = {
  id: string;
  kind: string;
  status: string;
  summary: string;
  details: McpApprovalDetails;
  expiresAt: string;
};

export type McpApprovalDetails = {
  timeZone?: string | null;
  travelerName?: string;
  recipients?: { displayName: string }[];
  phoneNumbers?: string[];
  [key: string]: unknown;
};

export const mcpApprovalKeys = {
  detail: (id: string) => ["mcp-approval", id] as const,
};

export const mcpApprovalOptions = (id: string) => queryOptions({
  queryKey: mcpApprovalKeys.detail(id),
  queryFn: () => apiFetch<{ success: true; proposal: McpApproval }>(`/mcp/approvals/${id}`),
});

export const decideMcpApprovalOptions = (id: string) => mutationOptions({
  mutationKey: ["mcp-approval", id, "decision"],
  mutationFn: (decision: "approve" | "decline") => apiFetch<{ success: true; status: string }>(`/mcp/approvals/${id}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Journiful-Approval": "1" },
    body: JSON.stringify({ decision }),
  }),
});
