import { Linking, Text, View } from "react-native";
import { Link } from "expo-router";
import { Screen } from "@/components/ui/Screen";
import { Band } from "@/components/ui/Band";
import { Column } from "@/components/ui/Column";
import { InlineAction } from "@/components/ui/InlineAction";
import { SUPPORT_EMAIL } from "@journiful/shared/legal";

/** Public contact page for people who need help before they can sign in. */
export default function Support() {
  return (
    <Screen>
      <Band tone="baltic">
        <Column lead>
          <Text className="font-display-black text-display-lg uppercase text-ink">
            Journiful support
          </Text>
          <Text className="font-body text-lg leading-snug text-ink">
            Get help with your account or a trip you are planning with
            Journiful.
          </Text>
        </Column>
      </Band>

      <Column>
        <View className="gap-4">
          <Text className="font-display-semibold text-heading-lg uppercase text-ink">
            Contact us
          </Text>
          <Text className="font-body text-base leading-relaxed text-ink">
            Email <InlineAction
              label={SUPPORT_EMAIL}
              onPress={() => void Linking.openURL(`mailto:${SUPPORT_EMAIL}`)}
            />
            {" "}for help with Journiful.
          </Text>
          <Text className="font-body text-base leading-relaxed text-ink">
            For questions about how Journiful handles information, read our{" "}
            <Link href="/privacy" className="font-body-bold text-ink underline">
              Privacy Policy
            </Link>
            . You can also review our{" "}
            <Link href="/terms" className="font-body-bold text-ink underline">
              Terms of Service
            </Link>
            .
          </Text>
        </View>
      </Column>
    </Screen>
  );
}
