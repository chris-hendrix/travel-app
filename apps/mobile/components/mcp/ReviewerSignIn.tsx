import { useState } from "react";
import { Text, View } from "react-native";
import { useRouter } from "expo-router";
import { ApiError } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { createReviewerSession, startReviewerSession } from "@/lib/queries/reviewer-demo";

export function ReviewerSignIn({ returnTo }: { returnTo: string }) {
  const router = useRouter();
  const [opened, setOpened] = useState(false);
  const [password, setPassword] = useState("");
  const [state, setState] = useState<string | null>(null);
  const [csrf, setCsrf] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function openDoor() {
    setBusy(true);
    setError(null);
    try {
      const result = await startReviewerSession(returnTo);
      setState(result.state);
      setCsrf(result.csrf);
      setOpened(true);
    } catch {
      setError("Could not open demo sign-in. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await createReviewerSession({
        password,
        ...(state && csrf ? { state, csrf } : {}),
      });
      router.replace(result.returnTo as never);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setError("That demo password did not work. Check it and try again.");
      } else if (caught instanceof ApiError && caught.code === "INVALID_RETURN_STATE") {
        setState(null);
        setCsrf(null);
        setOpened(false);
        setError("This sign-in link expired. Open sign-in again to continue.");
      } else {
        setError("Could not sign in to the demo. Try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <View className="gap-4 border border-ink bg-paper p-5">
      <Text className="font-display-extrabold text-heading-lg text-ink">Journiful demo</Text>
      <Text className="font-body text-base leading-snug text-ink">
        Sign in with the private reviewer password. Your regular Journiful session stays separate.
      </Text>
      {!opened ? (
        <Button title={busy ? "Opening sign-in" : "Sign in to the demo"} disabled={busy} onPress={openDoor} />
      ) : (
        <View className="gap-4">
          <TextField
            label="Demo password"
            value={password}
            onChangeText={(value) => {
              setPassword(value);
              setError(null);
            }}
            placeholder="Paste reviewer password"
            secureTextEntry
            autoComplete="current-password"
            textContentType="password"
            maxLength={256}
            autoFocus
          />
          {error ? <Text role="alert" className="font-body text-sm text-ink">{error}</Text> : null}
          <Button title={busy ? "Signing in" : "Continue"} disabled={!password || busy} onPress={submit} />
        </View>
      )}
      {!opened && error ? <Text role="alert" className="font-body text-sm text-ink">{error}</Text> : null}
    </View>
  );
}
