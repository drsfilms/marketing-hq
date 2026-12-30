# HubSpot attribution

Set `HUBSPOT_TOKEN` for the HubSpot account. Connections checks property names and reports missing ones.
Use the internal property names in Account settings. The optional portal ID only adds links to deal names.

The first sync and the first sync each UTC day list all current deals and contacts. Only a full read removes
missing records. Other syncs start 15 minutes before the last successful read to allow for indexing delays.
Changing the list of requested properties also triggers a full read on the next sync.
The app keeps the deal properties, won and lost flags, linked contact and company IDs, and contacts' first URLs.

First touch matches the first source field exactly to the channel value. Any touch also checks each entry of the
semicolon-separated source field. A deal counts once in each matching channel. Do not add overlapping channels.

Pipeline uses the create date. Qualified pipeline uses the selected qualification date. Won revenue and lost count
use the close date and the corresponding closed flag. Win rate divides wins by wins plus losses. It is blank if
nothing closed. Missing amounts count as zero. Dates use the channel's account time zone.

Check a few deal links and totals against HubSpot. A missing field, short history or old sync can leave gaps.
The core negative check uses deal `utm_term` and the `kw` parameter on first URLs. Missing or stale CRM reports
block the check. Attribution works without a portal ID.
