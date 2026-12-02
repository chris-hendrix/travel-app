import { Suspense, useMemo } from "react";
import { Text, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Column } from "@/components/ui/Column";
import { InlineError } from "@/components/ui/InlineError";
import { LoadingBlock } from "@/components/ui/LoadingBlock";
import { Screen } from "@/components/ui/Screen";
import { Band } from "@/components/ui/Band";
import { ReviewerSignIn } from "@/components/mcp/ReviewerSignIn";
import { reviewerApprovalOptions, reviewerDecisionOptions, reviewerDemoKeys, type ReviewerApproval } from "@/lib/queries/reviewer-demo";
import { wallClock } from "@/lib/timezone";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function detailLines(details: Record<string, unknown>, timeZone: string | null): string[] {
  const lines: string[] = [];
  const visit = (value: unknown, label = "") => {
    if (/^(id|.*Id|timeZone)$/i.test(label)) return;
    if (value === null || value === undefined || value === "") return;
    const title = label.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");
    const heading = title ? `${title[0]!.toUpperCase()}${title.slice(1)}` : "";
    if (Array.isArray(value)) {
      if (label === "recipients") {
        for (const row of value) {
          if (row && typeof row === "object" && "displayName" in row) {
            lines.push(`Recipient: ${String(row.displayName)}`);
          }
        }
        return;
      }
      for (const item of value) visit(item, label);
      return;
    }
    if (typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, key);
      return;
    }
    let display = String(value);
    if (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value)) {
      const wall = wallClock(value, timeZone);
      display = `${wall.date} · ${wall.time}`;
    }
    lines.push(heading ? `${heading}: ${display}` : display);
  };
  for (const [key, value] of Object.entries(details)) visit(value, key);
  return lines;
}

function savedStatus(status: ReviewerApproval["status"]): string | null {
  switch (status) {
    case "completed": return "This change was applied. Return to the assistant to see the result.";
    case "approved": return "You approved this change. Return to the assistant to finish applying it.";
    case "declined": return "You declined this change. No trip details were changed.";
    case "expired": return "This approval expired. Return to the assistant to prepare a new review.";
    default: return null;
  }
}

function DemoApprovalContent() {
  const { id: queryId } = useLocalSearchParams<{ id?: string }>();
  const queryClient = useQueryClient();
  const approvalId = typeof queryId === "string" && UUID.test(queryId) ? queryId : null;
  const approval = useQuery({ ...reviewerApprovalOptions(approvalId ?? ""), enabled: !!approvalId });
  const mutation = useMutation({
    ...reviewerDecisionOptions(approvalId ?? ""),
    onSuccess: async ({ status }) => {
      await queryClient.setQueryData<{ success: true; proposal: ReviewerApproval }>(
        reviewerDemoKeys.approval(approvalId ?? ""),
        (current) => current ? { ...current, proposal: { ...current.proposal, status } } : current,
      );
    },
  });
  const failure = approval.error;
  const signedOut = failure instanceof ApiError && failure.status === 401;
  const expired = failure instanceof ApiError && (failure.status === 410 || failure.code === "APPROVAL_EXPIRED");
  const returnTo = approvalId ? `/mcp/demo-approval?id=${encodeURIComponent(approvalId)}` : "/mcp/demo-trip";
  const proposal = approval.data?.proposal;
  const timeZone = typeof proposal?.details.timeZone === "string" ? proposal.details.timeZone : null;
  const lines = useMemo(() => proposal ? detailLines(proposal.details, timeZone) : [], [proposal, timeZone]);

  if (!approvalId) {
    return <Screen><Column lead>
      <Text className="font-display-extrabold text-display-md uppercase text-ink">Approval link unavailable</Text>
      <Text className="font-body text-base leading-snug text-ink">Open the approval link from Journiful again.</Text>
    </Column></Screen>;
  }
  if (signedOut) {
    return <Screen><Column lead>
      <Text className="font-display-extrabold text-display-md uppercase text-ink">Sign in to review</Text>
      <Text className="font-body text-base leading-snug text-ink">This approval belongs to the Journiful reviewer demo.</Text>
      <ReviewerSignIn returnTo={returnTo} />
    </Column></Screen>;
  }
  if (expired) {
    return <Screen><Column lead>
      <Text className="font-display-extrabold text-display-md uppercase text-ink">Approval expired</Text>
      <Text className="font-body text-base leading-snug text-ink">Return to the assistant to prepare a new review.</Text>
    </Column></Screen>;
  }
  if (approval.isLoading) return <Screen><Column><LoadingBlock label="Getting the approval" /></Column></Screen>;
  if (approval.isError || !proposal) {
    return <Screen><Column><InlineError message="This approval is unavailable." onRetry={() => void approval.refetch()} /></Column></Screen>;
  }

  const statusMessage = savedStatus(proposal.status);
  return (
    <Screen>
      <Band tone="lilac">
        <Column lead>
          <Text className="font-body-bold text-sm text-ink">Reviewer demo</Text>
          <Text className="font-display-extrabold text-display-md uppercase text-ink">Review this change</Text>
          <Text className="font-body text-base leading-snug text-ink">{statusMessage ?? proposal.summary}</Text>
          {timeZone ? <Text className="font-body text-sm text-ink">Times shown in {timeZone}</Text> : null}
        </Column>
      </Band>
      <Column>
        {lines.length ? <View className="gap-3 border-b border-ink py-5">{lines.map((line, index) => (
          <Text key={`${index}-${line}`} className="font-body text-base text-ink">{line}</Text>
        ))}</View> : null}
        {proposal.status === "pending" ? (
          <View className="gap-3 py-5">
            <Button title={mutation.isPending ? "Saving" : "Approve change"} disabled={mutation.isPending} onPress={() => mutation.mutate("approve")} />
            <Button title="Decline" variant="secondary" disabled={mutation.isPending} onPress={() => mutation.mutate("decline")} />
          </View>
        ) : null}
        {mutation.isError ? <Text role="alert" className="font-body text-sm text-ink">Could not record your decision. Check your connection and try again.</Text> : null}
      </Column>
    </Screen>
  );
}

export function ReviewerApproval() {
  return <Suspense fallback={null}><DemoApprovalContent /></Suspense>;
}
