import posthog from "posthog-js";

// Thin wrapper over PostHog so call sites never touch the SDK directly and never
// throw: analytics must not be able to break the writer. A no-op on the server and
// when no key is configured (posthog is only initialised in
// instrumentation-client.ts when NEXT_PUBLIC_POSTHOG_KEY is set).
//
// Privacy rule for every call site: properties are counts, ids, and flags —
// NEVER manuscript text, chapter/book titles, or names.

type Props = Record<string, string | number | boolean | null | undefined>;

export function track(
  event: string,
  props?: Props,
  opts?: { unloading?: boolean; timestamp?: Date }
) {
  try {
    if (typeof window === "undefined" || !posthog.__loaded) return;
    posthog.capture(event, props, {
      // sendBeacon survives a closing tab; a normal fetch would be cancelled.
      ...(opts?.unloading ? { transport: "sendBeacon" as const } : {}),
      // Back-dates an event reported late (e.g. a recovered writing session).
      ...(opts?.timestamp ? { timestamp: opts.timestamp } : {}),
    });
  } catch {}
}

/** Whoever events are currently attributed to, or null before PostHog loads. */
export function analyticsId(): string | null {
  try {
    if (typeof window === "undefined" || !posthog.__loaded) return null;
    return posthog.get_distinct_id() ?? null;
  } catch {
    return null;
  }
}

export function identify(userId: string) {
  try {
    if (typeof window === "undefined" || !posthog.__loaded) return;
    // Account id only — no email or name is sent to PostHog.
    if (posthog.get_distinct_id() !== userId) posthog.identify(userId);
  } catch {}
}

export function resetIdentity() {
  try {
    if (typeof window === "undefined") return;
    // Unfinished writing sessions saved by lib/useWritingSessions.ts — the privacy
    // policy promises analytics data on the device is cleared at sign-out.
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith("hc.writingSession.")) localStorage.removeItem(k);
    }
  } catch {}
  try {
    if (typeof window === "undefined" || !posthog.__loaded) return;
    posthog.reset();
  } catch {}
}
