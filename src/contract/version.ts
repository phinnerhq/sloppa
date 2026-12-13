// The compiler embeds one version in the CLI, sync reports and OpenAPI document.
declare const SLOPPA_VERSION: string
export const version = typeof SLOPPA_VERSION === "string" ? SLOPPA_VERSION : "0.0.0-dev"
