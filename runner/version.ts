/** Set by scripts/build-pt.ts in a release; a checkout has none. */
declare const PI_TERM_VERSION: string | undefined;

export const VERSION = typeof PI_TERM_VERSION === "string" ? PI_TERM_VERSION : "0.0.0-dev";
