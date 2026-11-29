import { Suspense, useEffect, useState } from "react";
import { Link, useLocalSearchParams, useRouter } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { Button } from "@/components/ui/Button";
import { Column } from "@/components/ui/Column";
import { Screen } from "@/components/ui/Screen";
import { clearPendingMcpApproval, getPendingMcpApproval, setPendingMcpApproval } from "@/lib/mcp-approval";
import { decideMcpApprovalOptions, mcpApprovalOptions } from "@/lib/queries/mcp-approval";
import { isDemoIdentity, useAuth } from "@/lib/authStore";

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
  if (!sessionUser) return <Screen><Column lead><Text className="font-display-extrabold text-display-md uppercase text-ink">Sign in to review</Text><Text className="font-body text-base text-ink">This approval stays in this browser tab while you sign in.</Text><Link href="/login" className="font-body-bold text-base text-ink underline">Continue to sign in</Link></Column></Screen>;
  if (!sessionUser.profileComplete) return <Screen><Column lead><Text className="font-display-extrabold text-display-md uppercase text-ink">Finish your profile</Text><Text className="font-body text-base text-ink">Complete your Journiful profile to review this change.</Text><Button title="Continue" onPress={() => router.replace("/complete-profile")} /></Column></Screen>;
  if (approval.isLoading) return <Screen><Column lead><Text className="font-body text-base text-ink">Loading approval…</Text></Column></Screen>;
  if (approval.isError || !approval.data?.success) return <Screen><Column lead><Text className="font-display-extrabold text-display-md uppercase text-ink">Approval unavailable</Text><Text className="font-body text-base text-ink">It may have expired, or it belongs to another Journiful account. Sign in with the account that started this change, or return to the assistant to prepare a new review.</Text><Button title="Switch account" variant="secondary" onPress={() => { void signOut().finally(() => router.replace("/login")); }} /><Button title="Clear this approval" variant="secondary" onPress={() => { clearPendingMcpApproval(); setProposalId(null); }} /></Column></Screen>;

  const proposal = approval.data.proposal;
  const details = JSON.stringify(proposal.details, null, 2);
  return <Screen><Column lead>
    <View className="gap-3">
      <Text className="font-display-extrabold text-display-md uppercase text-ink">Review this change</Text>
      <Text className="font-body text-base leading-snug text-ink">{decision ? `Change ${decision}. Return to the assistant to finish.` : proposal.summary}</Text>
    </View>
    {details ? <View className="border border-ink bg-white p-4"><Text className="font-body text-sm text-ink">{details}</Text></View> : null}
    {decision || proposal.status !== "pending" ? null : <View className="gap-3"><Button title={mutation.isPending ? "Saving" : "Approve change"} disabled={mutation.isPending} onPress={() => mutation.mutate("approve")} /><Button title="Decline" variant="secondary" disabled={mutation.isPending} onPress={() => mutation.mutate("decline")} /></View>}
    {mutation.isError ? <Text role="alert" className="font-body text-sm text-ink">Could not record your decision. Check your connection and try again.</Text> : null}
  </Column></Screen>;
}

export default function McpApproval() {
  return <Suspense fallback={null}><ApprovalContent /></Suspense>;
}
