# Search Console snapshots

A small Cloudflare Worker that reads Google Search Console once a day and keeps the result, so an agent in the cloud can
read search numbers without a browser that is signed in to Google. It is free and read-only. It has no public address:
it only runs on its schedule (09:17 UTC) and writes to its own private R2 bucket.

For each site in `SITES` it stores one JSON snapshot as `<site>/latest.json` and `<site>/<day>.json`:

| Field | What it holds |
|---|---|
| `lastDay` | the last day Google has data for (two to three days back); every period ends there |
| `totals` | clicks, impressions, CTR and average position for `28d`, `prev28d` and `90d` |
| `days` | the 28 days one by one |
| `queries`, `pages` | the top 100 queries and top 200 pages of the 28 days |
| `generativeAi` | the same 28 days for Google's AI answers in web search only (AI Overviews, AI Mode): clicks and impressions, by day and by page. These are also part of `totals`. Google gives no position and no queries here. No rows means nothing was shown and is kept as 0; `null` means Google refused the question, see `errors`. Data starts on 2026-05-18 ([Google's note](https://developers.google.com/search/blog/2026/12/search-console-api-ai-platforms)) |
| `sitemaps` | each sitemap the site has in Search Console: last download, errors, warnings, pages submitted |
| `index` | for each page the sitemaps list (200 at most): Google's verdict, coverage state and last crawl |
| `errors` | the parts Google refused, if any; the other parts are still there |

`index` only covers pages in the sitemaps. Search Console's own Pages report also counts addresses Google found
elsewhere, so the two counts differ.

A run that fails as a whole (for example the account cannot see the site) leaves `latest` as it was and writes the reason
to `<site>/last-error.json`.

## Set up

1. **Google Cloud.** In a project, turn on the **Google Search Console API** and create a service account with no role.
2. **Key.** Make the key pair on the machine you deploy from and give Google only the certificate:

   ```
   openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 3650 -subj "/CN=search-console-reader"
   ```

   In the service account, **Keys**, **Add key**, **Upload existing key**, paste `cert.pem`. The private key never goes
   to Google or through a browser.
3. **Search Console.** **Settings**, **Users and permissions**, **Add user**: the service account's address, **Restricted**.
   Since April 2026 this dialog refuses newly made service accounts with "Failed to add user: email not found"
   (seen here on 2026-12-30). Waiting does not help; it is a fault on Google's side. If you get it, use
   "When Add user fails" below, then come back to step 4.
4. **Deploy**, from this folder:

   ```
   npx wrangler@4.177.0 deploy --var 'SITES:["sc-domain:example.com"]'
   node -e 'console.log(JSON.stringify({client_email:process.argv[1],private_key:require("fs").readFileSync("key.pem","utf8")}))' <service account address> \
     | npx wrangler@4.177.0 secret put GOOGLE_CREDENTIALS
   ```

   Then delete `key.pem`. To replace the key later, repeat steps 2 and 4 and remove the old key in Google.

### When Add user fails

This route worked on 2026-12-30. It needs an owner of the site to sign in to Google once and it changes who can see
the site, so the owner has to agree to it first. The service account is an owner for a few minutes, between steps 1 and 3.

1. **Add the account as an owner, through the Site Verification API.** The owner opens Google's
   [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/), authorizes the one scope
   `https://www.googleapis.com/auth/siteverification`, and then:
   - `GET https://www.googleapis.com/siteVerification/v1/webResource` lists the sites and their `owners`.
   - `PUT https://www.googleapis.com/siteVerification/v1/webResource/<id>` with the same resource and the service
     account's address added to `owners`. For a domain property the id is `dns://example.com`, written
     `dns%3A%2F%2Fexample.com` in the address. Send every existing owner back, or they are removed.
2. **Let the account add the site to its own list.** Signed in as the service account with the scope
   `https://www.googleapis.com/auth/webmasters`: `PUT https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com`
   (204). Until this call the account sees no site and every query answers 403.
3. **Lower it to Restricted.** In Search Console, **Settings**, **Users and permissions**, the account's row,
   **Change permissions**, **Restricted**. This also takes it off the owner list: read the list again with the `GET`
   of step 1 to be sure.
4. **Take the Playground's access away.** In the owner's Google Account, **Third-party apps and services**
   (`myaccount.google.com/connections`), **Google OAuth 2.0 Playground**, **Delete all connections**.

A Restricted user can read everything this Worker asks for: search analytics, sitemaps and URL Inspection.
The Worker itself only ever asks for the scope `webmasters.readonly`.

## Read a snapshot

```
npx wrangler@4.177.0 r2 object get --remote "<bucket>/sc-domain:example.com/latest.json" --pipe
```

or `GET /accounts/<account>/r2/buckets/<bucket>/objects/<key>` on the Cloudflare API. The deploy prints the bucket's name.

## Test

`node --test` in this folder. The tests use a stand-in for Google and send nothing out.

## Limits

Google allows 2,000 page inspections a day for one site; this Worker asks for 200 at most. Search Console keeps 16 months
of search data; the daily snapshots in the bucket are kept until someone deletes them.
