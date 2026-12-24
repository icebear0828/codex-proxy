/**
 * Known stock releases of `config/model-pricing.yaml` (#907).
 *
 * Docker images bake the shipped pricing catalog into `/defaults` and read it
 * from there instead of seeding it into the mounted config volume. Volumes that
 * were seeded by an older image still carry a copy of the catalog, and a stale
 * copy must not silently outrank the (newer) values the running image ships.
 *
 * A config-volume copy is therefore only treated as "stock" — i.e. safe to
 * ignore in favor of the image defaults — when its contents match one of the
 * exact releases below. Anything else is a user edit and stays authoritative
 * for the models it lists.
 *
 * Recognition is content-based on purpose: mtimes, sizes, file names and commit
 * ids are all unreliable on a bind mount that the user may have touched. The
 * digest is SHA-256 over the file bytes after normalizing CRLF to LF only, so a
 * Windows checkout or editor that rewrote line endings still matches while any
 * semantic edit (or even a whitespace/comment change) does not.
 *
 * Provenance — every distinct version of `config/model-pricing.yaml` on
 * `git log origin/dev -- config/model-pricing.yaml` before this migration
 * (oldest first). New images no longer seed pricing, so future catalog changes
 * do not require adding a digest. Keep the historical entries for upgrades:
 *
 *   cfd40a999c615e6dde59ba480fffb1cd7aa950c418404edd9f276668caccd888
 *     initial bundled catalog — 625862f, 2026-08-18
 *   cd92ac5335c684c06f0eb590818c76906ac5d450049c0f158d9c972d8203c3a8
 *     GPT-6 Astra / GPT-Reserve — c658ebf, 2026-09-03
 *   4e12164756b5ecb74fa8e3c70dfff40c4e53b5dbcb67a679d5ca90013a9360b4
 *     -max/-ultra tier resolution and bare gpt-6 names — 7f5487b, 2026-09-13
 *   2fff5654dcb0342d8763443e7e380ad259e0fe860ec1b5edc4ca13497286cf01
 *     gpt-6.1 catalog entries — 73d962b, 2026-11-03
 *   84baa93e897417de9acb7f2cfe0657fff09e30e0d321acadc6e0f81c310104fb
 *     drop stale model references — 273230f, 2026-11-03
 *   bbc8c422183343ae0b66e0a74c5f744255f505661b53188aefacafdb1baedeed
 *     GPT-6.2/6.3 support — c415e21, 2026-12-12
 *
 * The list is intentionally explicit rather than derived at runtime: a Docker
 * image cannot see the repository history, and hashing decisions must never
 * depend on a network fetch.
 */
export const STOCK_MODEL_PRICING_SHA256: ReadonlySet<string> = new Set([
  "cfd40a999c615e6dde59ba480fffb1cd7aa950c418404edd9f276668caccd888",
  "cd92ac5335c684c06f0eb590818c76906ac5d450049c0f158d9c972d8203c3a8",
  "4e12164756b5ecb74fa8e3c70dfff40c4e53b5dbcb67a679d5ca90013a9360b4",
  "2fff5654dcb0342d8763443e7e380ad259e0fe860ec1b5edc4ca13497286cf01",
  "84baa93e897417de9acb7f2cfe0657fff09e30e0d321acadc6e0f81c310104fb",
  "bbc8c422183343ae0b66e0a74c5f744255f505661b53188aefacafdb1baedeed",
]);
