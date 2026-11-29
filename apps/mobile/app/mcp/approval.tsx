import { Suspense, useEffect, useState } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { Button } from "@/components/ui/Button";
import { Column } from "@/components/ui/Column";
import { Screen } from "@/components/ui/Screen";
import { clearPendingMcpApproval, getPendingMcpApproval, setPendingMcpApproval } from "@/lib/mcp-approval";
import { decideMcpApprovalOptions, mcpApprovalOptions } from "@/lib/queries/mcp-approval";
import { isDemoIdentity, useAuth } from "@/lib/authStore";
import { wallClock } from "@/lib/timezone";

function approvalDetailsText(details: Record<string, unknown>, timeZone: string | null): string {
  const lines: string[] = [];
  const visit = (value: unknown, label?: string) => {
    if (label === "timeZone" || label === "travelerName" || (label && (label === "id" || /Id$/.test(label)))) return;
    if (value === null || value === undefined || value === "") return;
    const rawHeading = label ? label.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ") : "";
    const heading = rawHeading ? rawHeading[0]!.toUpperCase() + rawHeading.slice(1) : "";
    if (Array.isArray(value)) {
      if (label === "recipients") {
        for (const recipient of value) if (recipient && typeof recipient === "object" && "displayName" in recipient) lines.push(`Recipient: ${String(recipient.displayName)}`);
        return;
      }
      lines.push(`${heading}: ${value.map(String).join(", ")}`);
      return;
    }
    if (typeof value === "object") {
      if (label) lines.push(`${heading}:`);
      for (const [key, child] of Object.entries(value)) visit(child, key);
      return;
    }
    let rendered = String(value);
    if (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value)) {
      const local = wallClock(value, timeZone);
      rendered = `${local.date} ${local.time}`;
    }
    lines.push(`${heading ? `${heading}: ` : ""}${rendered}`);
  };
  if (details.timeZone) lines.push(`Trip time zone: ${details.timeZone}`);
  if (details.travelerName) lines.push(`Traveler: ${details.travelerName}`);
  for (const [key, value] of Object.entries(details)) visit(value, key);
  return lines.join("\n");
}

function ApprovalContent() {
  const { id: queryId } = useLocalSearchParams<{ id?: string }>();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { user, status, signOut } = useAuth();
  const [proposalId, setProposalId] = useState<string | null>(null);
  const [decision, setDecision] = useState<"approved" | "declined" | null>(null);
  const sessionUser = isDemoIdentity(user) ? null : user;

  useEffect(() => {
    const id = typeof queryId === "string" ? queryId : getPendingMcpApproval();
    if (id && /^[0-9a-f-]{36}$/i.test(id)) {
      setPendingMcpApproval(id);
      setProposalId(id);
    }
  }, [queryId]);

  const approval = useQuery({ ...mcpApprovalOptions(proposalId ?? ""), enabled: !!proposalId && !!sessionUser?.profileComplete });
  const mutation = useMutation({ ...decideMcpApprovalOptions(proposalId ?? ""), onSuccess: async (_result, selected) => {
    const nextDecision = selected === "approve" ? "approved" : "declined";
    setDecision(nextDecision);
    clearPendingMcpApproval();
    await queryClient.invalidateQueries({ queryKey: ["mcp-approval", proposalId] });
  } });

  if (status === "restoring") return <Screen><Column lead><Text className="font-body text-base text-ink">Checking your Journiful session…</Text></Column></Screen>;
  if (!proposalId) return <Screen><Column lead><Text className="font-display-extrabold text-display-md uppercase text-ink">Approval link missing</Text><Text className="font-body text-base text-ink">Open the link from your connected assistant again.</Text></Column></Screen>;
  if (!sessionUser) return <Screen><Column lead><Text className="font-display-extrabold text-display-md uppercase text-ink">Sign in to review</Text><Text className="font-body text-base text-ink">This approval stays in this browser tab while you sign in.</Text><Button title="Continue to sign in" onPress={() => router.push("/login")} /></Column></Screen>;
  if (!sessionUser.profileComplete) return <Screen><Column lead><Text className="font-display-extrabold text-display-md uppercase text-ink">Finish your profile</Text><Text className="font-body text-base text-ink">Complete your Journiful profile to review this change.</Text><Button title="Continue" onPress={() => router.replace("/complete-profile")} /></Column></Screen>;
  if (approval.isLoading) return <Screen><Column lead><Text className="font-body text-base text-ink">Loading approval…</Text></Column></Screen>;
  if (approval.isError || !approval.data?.success) {
    const expired = (approval.error as { code?: string } | null)?.code === "APPROVAL_EXPIRED";
    if (expired) clearPendingMcpApproval();
    return <Screen><Column lead><Text className="font-display-extrabold text-display-md uppercase text-ink">{expired ? "Approval expired" : "Approval unavailable"}</Text><Text className="font-body text-base text-ink">{expired ? "Return to the assistant to prepare a new review." : "This approval may belong to another Journiful account. Sign in with the account that started this change."}</Text>{!expired ? <Button title="Switch account" variant="secondary" onPress={() => { void signOut().finally(() => router.replace("/login")); }} /> : null}<Button title="Back to trips" variant="secondary" onPress={() => { clearPendingMcpApproval(); router.replace("/trips"); }} /></Column></Screen>;
  }

  const proposal = approval.data.proposal;
  const timeZone = proposal.details && typeof proposal.details === "object" && "timeZone" in proposal.details && typeof proposal.details.timeZone === "string" ? proposal.details.timeZone : null;
  const details = proposal.details ? approvalDetailsText(proposal.details, timeZone) : "";
  const savedStatus = proposal.status === "completed" ? "This change was applied. Return to the assistant to see the result." : proposal.status === "approved" ? "You approved this change. Return to the assistant to finish applying it." : proposal.status === "declined" ? "You declined this change. No trip details were changed." : proposal.status === "expired" ? "This approval expired. Return to the assistant to prepare a new review." : null;
  return <Screen><Column lead>
    <View className="gap-3">
      <Text className="font-display-extrabold text-display-md uppercase text-ink">Review this change</Text>
      <Text className="font-body text-base leading-snug text-ink">{decision ? `Change ${decision}. Return to the assistant to finish.` : savedStatus ?? proposal.summary}</Text>
    </View>
    {details ? <View className="border border-ink bg-white p-4"><Text className="font-body text-sm text-ink">{details}</Text></View> : null}
    {decision || proposal.status !== "pending" ? null : <View className="gap-3"><Button title={mutation.isPending ? "Saving" : "Approve change"} disabled={mutation.isPending} onPress={() => mutation.mutate("approve")} /><Button title="Decline" variant="secondary" disabled={mutation.isPending} onPress={() => mutation.mutate("decline")} /></View>}
    {mutation.isError ? <Text role="alert" className="font-body text-sm text-ink">Could not record your decision. Check your connection and try again.</Text> : null}
  </Column></Screen>;
}

export default function McpApproval() {
  return <Suspense fallback={null}><ApprovalContent /></Suspense>;
}
