/**
 * PostHog project token for dfly's anonymous usage pings. EMPTY until the Dragonfly team sets it: with no token,
 * telemetry is completely inactive (no network, no first-run notice, no id file).
 * Set it at build time here, or at runtime with DFLY_POSTHOG_KEY (used by tests).
 * Before enabling, in the PostHog project settings turn on IP data discarding: the capture docs do not say that
 * `$ip`/`$geoip_disable` event properties are honoured, so it is configured server-side instead.
 */
export const POSTHOG_KEY = "";
export const POSTHOG_HOST = "https://us.i.posthog.com";
