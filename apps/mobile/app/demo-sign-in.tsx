import { useState } from "react";
import { Link, useRouter } from "expo-router";
import { Text, View } from "react-native";
import { ActionRow } from "@/components/ui/ActionRow";
import { Button } from "@/components/ui/Button";
import { Column } from "@/components/ui/Column";
import { Screen } from "@/components/ui/Screen";
import { TextField } from "@/components/ui/TextField";
import { useAuth } from "@/lib/authStore";
import { toErrorCopy } from "@/lib/queries/errors";
import { destinationForRequiresProfile } from "@/lib/queries/auth";
import { afterSignInDestination } from "@/lib/mcp-approval";

const DEMO_PASSWORD = /^[A-Za-z0-9_-]{43}$/;

/** A separate doorway for reviewers; the ordinary SMS sign-in stays unchanged. */
export default function DemoSignIn() {
  const router = useRouter();
  const { demoSignIn } = useAuth();
  const [password, setPassword] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!DEMO_PASSWORD.test(password)) {
      setFailure("Enter the private demo password.");
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const { requiresProfile } = await demoSignIn(password);
      router.replace(
        afterSignInDestination(
          destinationForRequiresProfile(requiresProfile),
        ),
      );
    } catch (caught) {
      const copy = toErrorCopy(caught);
      setFailure(
        copy.offline
          ? "You're offline. Check your connection and try again."
          : copy.message ?? "That demo password could not sign you in.",
      );
      setPassword("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen>
      <Column lead>
        <View className="gap-3">
          <Text className="font-display-extrabold text-display-md uppercase text-ink">
            Reviewer demo sign in
          </Text>
          <Text className="font-body text-base leading-snug text-ink">
            Enter the private demo password provided to you. This signs you into
            the Journiful sample account without sending a text.
          </Text>
        </View>

        <TextField
          label="Demo password"
          value={password}
          onChangeText={(next) => {
            setPassword(next.slice(0, 43));
            setFailure(null);
          }}
          placeholder="Paste the password"
          error={failure ?? undefined}
          autoComplete="current-password"
          textContentType="password"
          secureTextEntry
          autoCapitalize="none"
          maxLength={43}
          autoFocus
        />

        <ActionRow>
          <Button
            title={busy ? "Signing in" : "Sign in"}
            disabled={busy || !DEMO_PASSWORD.test(password)}
            onPress={() => void submit()}
          />
          <Link
            href="/login"
            className="min-h-[44px] justify-center self-start px-2 py-3 font-body-bold text-sm text-ink underline"
          >
            Use phone sign in
          </Link>
        </ActionRow>
      </Column>
    </Screen>
  );
}
