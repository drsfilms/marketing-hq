# Meta URL tags

Register the destination ad set in Account settings under UTM registry. Key `adSets` by its numeric id. Give it a
short `slug` and the current `name`. Use lowercase letters, digits and single hyphens, at most 24 characters.
Check the matching CRM options on contacts and deals first.

The source and medium default to `meta-ads` and `paid-social`. The campaign is the destination ad set's slug.
Content comes from the ad name. Keep the raw URL for cases where multiple ad sets share a slug.

An unregistered destination blocks a launch. When a stored name differs from the live name, check the audience
before updating the name. Never change an assigned slug. Retire it with the old audience. Register a duplicate
under its own id and reuse the slug only for the same audience.

To correct a live ad, review the tags first. The retag action swaps the creative on the same ad and keeps its id.
It requires manual writes to be enabled. Verify the destination and tags on the platform afterwards.
