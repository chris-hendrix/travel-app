import { Suspense, useMemo } from "react";
import { Text, View } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Column } from "@/components/ui/Column";
import { InlineError } from "@/components/ui/InlineError";
import { LoadingBlock } from "@/components/ui/LoadingBlock";
import { Screen } from "@/components/ui/Screen";
import { Band } from "@/components/ui/Band";
import { ReviewerSignIn } from "@/components/mcp/ReviewerSignIn";
import { formatDateRange, formatDay } from "@/lib/dateRange";
import { wallClock } from "@/lib/timezone";
import { reviewerTripOptions, reviewerTripsOptions, type ReviewerTrip } from "@/lib/queries/reviewer-demo";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function localTime(value: string | null | undefined, timeZone: string | null): string | null {
  if (!value) return null;
  const wall = wallClock(value, timeZone);
  return `${wall.date} · ${wall.time}`;
}

function dateLabel(start: string | null, end: string | null): string {
  if (start && end) return formatDateRange(start, end);
  if (start) return formatDay(start);
  return "Dates to be announced";
}

function DemoTripContent() {
  const { id: queryId } = useLocalSearchParams<{ id?: string }>();
  const router = useRouter();
  const tripId = typeof queryId === "string" && UUID.test(queryId) ? queryId : null;
  const trips = useQuery({ ...reviewerTripsOptions(), enabled: !queryId });
  const tripQuery = useQuery({ ...reviewerTripOptions(tripId ?? ""), enabled: !!tripId });
  const failure = tripId ? tripQuery.error : trips.error;
  const loading = tripId ? tripQuery.isLoading : trips.isLoading;
  const signedOut = failure instanceof ApiError && failure.status === 401;
  const retry = tripId ? () => void tripQuery.refetch() : () => void trips.refetch();
  const returnTo = tripId ? `/mcp/demo-trip?id=${encodeURIComponent(tripId)}` : "/mcp/demo-trip";

  if (queryId && !tripId) {
    return (
      <Screen>
        <Column lead>
          <Text className="font-display-extrabold text-display-md uppercase text-ink">Trip link unavailable</Text>
          <Text className="font-body text-base leading-snug text-ink">Open the demo trip link from Journiful again.</Text>
          <Button title="Back to demo trips" variant="secondary" onPress={() => router.replace("/mcp/demo-trip")} />
        </Column>
      </Screen>
    );
  }

  if (signedOut) {
    return (
      <Screen>
        <Column lead>
          <Text className="font-display-extrabold text-display-md uppercase text-ink">Sign in to continue</Text>
          <Text className="font-body text-base leading-snug text-ink">This trip belongs to the Journiful reviewer demo.</Text>
          <ReviewerSignIn returnTo={returnTo} />
        </Column>
      </Screen>
    );
  }

  if (loading) {
    return <Screen><Column><LoadingBlock label={tripId ? "Getting the demo trip" : "Getting demo trips"} /></Column></Screen>;
  }

  if (tripId) {
    const trip = tripQuery.data?.trip;
    if (!trip) {
      return <Screen><Column><InlineError message="This demo trip is unavailable." retryTitle="Try again" onRetry={retry} /></Column></Screen>;
    }
    return <TripDetail trip={trip} />;
  }

  const results = trips.data?.trips ?? [];
  if (trips.isError) return <Screen><Column><InlineError message="Could not get the demo trips." onRetry={retry} /></Column></Screen>;
  return (
    <Screen>
      <Band tone="lilac">
        <Column lead>
          <Text className="font-display-extrabold text-display-md uppercase text-ink">Journiful demo trips</Text>
          <Text className="font-body text-base leading-snug text-ink">Sample trips are separate from real Journiful accounts.</Text>
        </Column>
      </Band>
      <Column>
        {results.length ? results.map((trip) => (
          <View key={trip.id} className="gap-2 border-b border-ink py-5">
            <Text className="font-display-extrabold text-heading-lg text-ink">{trip.name}</Text>
            <Text className="font-body text-base text-ink">{trip.destination}</Text>
            <Text className="font-body text-sm text-ink opacity-60">{dateLabel(trip.startDate, trip.endDate)}</Text>
            <Button title="Open trip" onPress={() => router.push(`/mcp/demo-trip?id=${trip.id}` as never)} />
          </View>
        )) : <InlineError message="There are no demo trips right now." />}
      </Column>
    </Screen>
  );
}

function TripDetail({ trip }: { trip: ReviewerTrip }) {
  const dateRange = useMemo(() => dateLabel(trip.startDate, trip.endDate), [trip.startDate, trip.endDate]);
  const timeZone = trip.preferredTimezone;
  return (
    <Screen>
      <Band tone="lilac">
        <Column lead>
          <Text className="font-body-bold text-sm text-ink">Reviewer demo</Text>
          <Text className="font-display-extrabold text-display-md uppercase text-ink">{trip.name}</Text>
          <Text className="font-body text-lg text-ink">{trip.destination}</Text>
          <Text className="font-body text-sm text-ink">{dateRange}</Text>
        </Column>
      </Band>
      <Column>
        {trip.description ? <Text className="font-body text-base leading-snug text-ink">{trip.description}</Text> : null}
        <View className="gap-3">
          <Text className="font-display-bold text-heading-md text-ink">Events</Text>
          {trip.events.length ? trip.events.map((event) => (
            <View key={event.id} className="gap-1 border-b border-ink py-4">
              <Text className="font-body-bold text-base text-ink">{event.name}</Text>
              {event.startTime ? <Text className="font-body text-sm text-ink">{localTime(event.startTime, timeZone)}</Text> : null}
              {event.location ? <Text className="font-body text-sm text-ink opacity-60">{event.location}</Text> : null}
            </View>
          )) : <Text className="font-body text-sm text-ink">No events yet.</Text>}
        </View>
        <View className="gap-3">
          <Text className="font-display-bold text-heading-md text-ink">Stay</Text>
          {trip.accommodations.length ? trip.accommodations.map((stay) => (
            <View key={stay.id} className="gap-1 border-b border-ink py-4">
              <Text className="font-body-bold text-base text-ink">{stay.name}</Text>
              {stay.checkIn ? <Text className="font-body text-sm text-ink">Check in · {localTime(stay.checkIn, timeZone)}</Text> : null}
              {stay.checkOut ? <Text className="font-body text-sm text-ink">Check out · {localTime(stay.checkOut, timeZone)}</Text> : null}
              {stay.address ? <Text className="font-body text-sm text-ink opacity-60">{stay.address}</Text> : null}
            </View>
          )) : <Text className="font-body text-sm text-ink">No stay saved.</Text>}
        </View>
        <View className="gap-3">
          <Text className="font-display-bold text-heading-md text-ink">Travel</Text>
          {trip.travel.length ? trip.travel.map((leg) => (
            <View key={leg.id} className="gap-1 border-b border-ink py-4">
              <Text className="font-body-bold text-base capitalize text-ink">{leg.travelType}</Text>
              {leg.departureLocation ? <Text className="font-body text-sm text-ink">From · {leg.departureLocation}</Text> : null}
              {leg.departureTime ? <Text className="font-body text-sm text-ink">Leaves · {localTime(leg.departureTime, timeZone)}</Text> : null}
              {leg.arrivalLocation ? <Text className="font-body text-sm text-ink">To · {leg.arrivalLocation}</Text> : null}
              {leg.arrivalTime ? <Text className="font-body text-sm text-ink">Arrives · {localTime(leg.arrivalTime, timeZone)}</Text> : null}
              {leg.transportMode || leg.flightNumber ? <Text className="font-body text-sm text-ink opacity-60">{[leg.transportMode, leg.flightNumber].filter(Boolean).join(" · ")}</Text> : null}
            </View>
          )) : <Text className="font-body text-sm text-ink">No travel saved.</Text>}
        </View>
        <View className="gap-3">
          <Text className="font-display-bold text-heading-md text-ink">Pinned places</Text>
          {trip.savedPlaces.length ? trip.savedPlaces.map((place) => (
            <View key={place.id} className="gap-1 border-b border-ink py-4">
              <Text className="font-body-bold text-base text-ink">{place.name}</Text>
              {place.address ? <Text className="font-body text-sm text-ink opacity-60">{place.address}</Text> : null}
            </View>
          )) : <Text className="font-body text-sm text-ink">No places pinned.</Text>}
        </View>
      </Column>
    </Screen>
  );
}

export function ReviewerTrip() {
  return <Suspense fallback={null}><DemoTripContent /></Suspense>;
}
