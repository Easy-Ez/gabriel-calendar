/**
 * Build identity reported by `GET /healthz`. `npm run build` replaces the compiled module with the
 * release version from sdks/node/package.json and the Git commit (scripts/build-info.mjs).
 */
export const build: { readonly version: string; readonly commit?: string } = { version: "0.0.0-unbuilt" };
