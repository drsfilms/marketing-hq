# AI Ad Manager

Read [README.md](README.md) and the [shared web guide](../../../shared/web/README.md). Use Node 22.13 or later.
Express and `bin/` use CommonJS. The Google Ads agent is TypeScript. The image runs Node 24 as the node user.

- Keep account data in Postgres. `clients/` holds empty defaults. Read settings at use time through `src/config_store.js`.
- Keep credentials in Worker secrets. Never log credentials, signed links or request headers. Keep the private Reddit
  grant out of the media routes. Only the Reddit callback is public.
- Use the shared client. Edit its source separately, never `packages/client`. Put HubSpot reads in `src/hubspot_source.js`.
- Reports read the selected account's synced rows. Keep the date, natural key, watched settings and failure state
  together when adding a report. Use SQL parameters. Treat account copy, model answers and HTML as untrusted.
- Change launch state only through `db.transition`. Compare the card hash in the claim. Use the returned package,
  including stored media hashes and Google clone content. Keep Reddit writes in this queue. Track each action
  against its launch and target. Initialize every target before sending. Use `finish` in `src/launches.js` after
  delivery, review, recovery and repair. Keep the Meta ad set copy and its setup separate. Save setup before
  copying any ads. Check retry coverage for the whole chain in the insert transaction. Never retry an unknown
  result or copy a successful target twice.
- Use the first covered day for both spend and deals. Preserve Meta history for retired objects. Use the ad
  account currency for spend and caps. Compare HubSpot amounts with spend only when both currency codes match.
  Read Meta archives for every period. Keep missing objects and skip daily deletes after a list failure.
  Use US dollars for paid API calls.
- Keep `src/actions.js` on every platform write. Enforce both locks, account selection, freshness, approval and caps.
  Record the attempt before sending. If the answer was lost, record unknown and stop. A person checks the platform.
- Use the same Postgres lease for a job and its HTTP entry point. Keep migrations safe to repeat. Use `src/paid.js`
  for paid calls. Keep Google validation, paused clones, UTM checks and pause safeguards covered by tests.
- Run `npm test` and `npm run typecheck`. Tests must work offline without secrets. Use stand-ins for every provider.
  Keep real accounts and paid calls out of smoke tests. Get approval before deploying or changing live switches.
