import type { LegalDocument } from "./types";

/**
 * The published copy itself: `app/privacy.tsx` renders this body, so the
 * in-app policy and journiful.app/privacy are the same document by
 * construction. Keep it word for word — the SMS program's consent record
 * names the version of the disclosure a person agreed to, and this is that
 * version.
 */
export const privacy: LegalDocument = {
  id: "privacy",
  title: "Privacy Policy",
  route: "/privacy",
  lastUpdated: "December 5, 2026",
  effective: "December 5, 2026",
  body: `
    This Privacy Policy describes how Journiful (“we,” “us,” or “our”)
    collects, uses, and shares information when you use our trip planning
    application and related services. This document is provided for
    informational purposes and does not constitute legal advice.

    ## Information We Collect

    We collect the following types of information:

    - **Phone number** — used for account registration, authentication, and SMS communications
    - **Display name** — the name you choose to identify yourself within trips
    - **Trip data** — itineraries, events, accommodations, messages, and other content you create or contribute to
    - **Usage data** — how you interact with the application, including pages visited and features used
    - **Device information** — browser type, operating system, and device identifiers used for security and troubleshooting
    - **Connected Journiful data** — when you connect an AI client such as ChatGPT, the structured fields sent to Journiful tools and the trip, event, stay, travel, place, and member details needed to answer them or carry out an approved change. This can include trip dates and destinations, itinerary details, saved-place locations, display names, and phone numbers you select for an invitation.

    ## Using Journiful with an AI client

    When you connect Journiful to an AI client using MCP, Journiful sends the
    client the structured inputs you send to its tools and the trip information
    needed for the tools you use. The information returned depends on your
    request and your access to the trip. It may include trip details, itinerary
    records, saved places, and selected member display names, profile photos,
    and shared-trip information. The AI client handles its prompts and tool
    responses under its own privacy terms.

    Journiful does not connect to or read your email or address book. Email
    messages and attachments stay in the email service or connector where you
    found them. If you choose to use details from a reservation, provide only
    the individual structured fields you want to add, such as an event name,
    date, time, location, stay, or travel details. Only the fields you submit
    are sent to Journiful; the source message, mailbox, and attachments are not
    accessed or imported. Contact searches stay in their source connector; you
    can submit an individual phone number or select an existing Journiful mutual
    for an invitation.

    Journiful may send a place search query, optional location bias, or selected
    place identifier to Google Places to return place results. A flight number
    and date may be sent to the flight lookup provider to find matching travel
    details. These lookups do not create a trip record by themselves. See the
    provider terms and privacy information linked from the app for Google Maps
    Platform features.

    Changes that require review are saved as a proposal so you can inspect them
    in Journiful before they are applied. Pending proposals expire after 20
    minutes. Reservation details are removed when an approved proposal is
    applied; a minimal result is retained for up to seven days so a completed
    action can be safely recognized if the client retries. Expired proposal
    details are removed during cleanup. OAuth connection and consent records
    are kept as needed to maintain the connection and authorize the client.
    Temporary browser sign-in records expire. Connection records are removed
    when you disconnect Journiful access from Profile. Disconnecting also
    removes pending or approved proposals; it does not remove trip records
    already added.

    ## How We Use Your Information

    - **App functionality** — to provide, maintain, and improve the Journiful trip planning experience
    - **SMS communications** — to send trip updates, event reminders, invite notifications, and verification codes
    - **Analytics** — to understand usage patterns and improve our service
    - **Security** — to detect and prevent fraud, abuse, and unauthorized access

    ## SMS Data Collection and Use

    When you opt in to Journiful Trip Notifications, we collect your phone
    number and a record of your consent (including the date, time, and
    version of the disclosure you agreed to). This data is used solely to
    send you transactional SMS messages related to your Journiful account
    and trip activity.

    **Your phone number and opt-in data will not be shared with or sold to
    third parties for marketing purposes.**

    SMS data is shared only with our messaging service provider (Twilio)
    for the purpose of delivering messages to you. For full details on our
    SMS program, see our [SMS Terms & Conditions](/sms-terms).

    ## Data Sharing

    We do **not** sell your personal data. We may share limited information with:

    - **Service providers** — trusted third parties such as Twilio (SMS delivery), cloud hosting providers, and analytics services that help us operate Journiful
    - **Legal requirements** — when required by law, regulation, or legal process
    - **Safety** — to protect the rights, safety, or property of Journiful, our users, or the public

    ## Data Retention and Deletion

    We retain your personal information for as long as your account is
    active or as needed to provide you with our services.

    You may delete your account yourself, from your profile screen within the
    Journiful application. The deletion takes effect immediately. For anything
    else relating to your account or your data, please contact
    [support@journiful.com](mailto:support@journiful.com).

    When you delete your account, we remove the account and the personal data
    on it, which includes your display name, your profile photo, your social
    handles, and your device's push notification registration. Your phone
    number is no longer tied to the account, so it may be used to create a new
    account.

    Your place in a trip is not removed. The trips you belong to, their
    itineraries, and the expense and settlement records naming you are retained
    as the records of the trip itself. They belong to the trip and to the other
    people on it, not to your account. Any personal data we keep is subject to
    the retention described above, except where retention is required by law.

    ## Your Rights

    You have the right to:

    - **Access** the personal information we hold about you
    - **Correct** inaccurate or incomplete information
    - **Delete** your account and personal data

    To exercise any of these rights, contact
    [support@journiful.com](mailto:support@journiful.com).

    ## Children's Privacy

    Journiful is not directed to children under the age of 13. We do not
    knowingly collect personal information from children under 13. If we
    become aware that we have collected data from a child under 13, we will
    take steps to delete it promptly.

    ## Changes to This Policy

    We may update this Privacy Policy from time to time. When we make
    material changes, we will notify you through the Journiful application
    or via SMS. Your continued use of Journiful after changes take effect
    constitutes acceptance of the updated policy.

    ## Contact Us

    If you have questions about this Privacy Policy, contact us at
    [support@journiful.com](mailto:support@journiful.com).
  `,
};
