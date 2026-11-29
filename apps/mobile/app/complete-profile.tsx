import { useEffect, useState } from "react";
import { Redirect, useRouter } from "expo-router";
import { Text, View } from "react-native";
import { ActionRow } from "@/components/ui/ActionRow";
import { Button } from "@/components/ui/Button";
import { QuietAction } from "@/components/ui/QuietAction";
import { Screen } from "@/components/ui/Screen";
import { TextField } from "@/components/ui/TextField";
import { isDemoIdentity, useAuth } from "@/lib/authStore";
import { initials } from "@/lib/profile";
import { formatPhoneForDisplay } from "@/lib/phone";
import { joinFacts } from "@/lib/wording";
import { Column } from "@/components/ui/Column";
import { POP_FILL, initialsHue } from "@/lib/eventColors";
import { afterSignInDestination } from "@/lib/mcp-approval";

/**
 * The third screen, and the only thing the API insists on before the app
 * is usable: what to call you.
 *
 * The web asks for a timezone here. The app detects one, so it is shown
 * as a fact rather than asked for, which is the same call the profile
 * screen already makes.
 *
 * The name is drawn above the field as it is typed, on the same ink
 * square the profile screen uses, because that is the clearest proof an
 * edit landed and it costs nothing to keep the two screens agreeing.
 */
export default function CompleteProfile() {
  const router = useRouter();
  const { user, completeProfile, signOut } = useAuth();
  // The demo fixture is viewer identity, not a session: on this screen
  // it reads as nobody signed in, so the landing answers rather than a
  // bounce to `/trips` with no session.
  const sessionUser = isDemoIdentity(user) ? null : user;

  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);

  const trimmed = name.trim();
  // The app detects the timezone rather than asking for it (see the
  // header comment); the server row is the source of truth once the
  // profile screen is wired (Phase 7), so this is display-only here.
  const deviceTimezone =
    Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Not set";
  const error =
    submitted && trimmed.length < 3
      ? "At least three characters."
      : undefined;

  // No session, nothing to complete. And somebody who is already through
  // belongs past this screen, which is what pressing back arrives as.
  // A signed-out reader lands on the landing, which explains the
  // product, rather than on a form.
  useEffect(() => {
    if (!sessionUser) router.replace("/");
  }, [sessionUser, router]);

  async function save() {
    setSubmitted(true);
    if (trimmed.length < 3) return;

    setBusy(true);
    try {
      await completeProfile(trimmed);
      router.replace(afterSignInDestination("/trips"));
    } finally {
      setBusy(false);
    }
  }

  if (sessionUser?.profileComplete) return <Redirect href={afterSignInDestination("/trips")} />;
  if (!sessionUser) return <Redirect href="/" />;

  return (
    <Screen>
<Column lead>
      <View className="gap-3">
        <Text className="font-display-extrabold text-display-md uppercase text-ink">
          Complete your profile
        </Text>
        <Text className="font-body text-base leading-snug text-ink">
          Tell the group who you are. You can change it later.
        </Text>
      </View>

      <View className="flex-row items-center gap-5">
        <View
            className={`h-16 w-16 items-center justify-center ${POP_FILL[initialsHue(trimmed)]}`}
          >
          <Text className="font-display-bold text-display-sm text-ink">
            {initials(trimmed)}
          </Text>
        </View>
        <View className="flex-1">
          <Text className="font-display-semibold text-heading-lg uppercase text-ink">
            {trimmed || "Your name"}
          </Text>
          <Text className="font-body text-sm text-ink">
            {formatPhoneForDisplay(user?.phoneNumber ?? "")}
          </Text>
        </View>
      </View>

      <TextField
        label="Display name"
        value={name}
        onChangeText={setName}
        placeholder="Ada Lovelace"
        error={error}
        maxLength={50}
        autoFocus
      />

      <View className="gap-1">
        <Text className="font-body-bold text-sm text-ink">Timezone</Text>
        <Text className="font-body text-sm text-ink">
          {joinFacts(deviceTimezone, "automatic")}
        </Text>
      </View>

      <ActionRow>
        <Button
          title={busy ? "Saving" : "Continue"}
          disabled={busy}
          onPress={() => void save()}
        />
        {/* Signing out rather than navigating home: at this point the
            session exists and the name does not, so the landing would
            only send them straight back here. */}
        <QuietAction
          label="Sign out"
          align="center"
          onPress={() => {
            signOut();
            router.replace("/");
          }}
        />
      </ActionRow>
    </Column></Screen>
  );
}
