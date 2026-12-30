---
description: Review the last Meta pause sweep, preview decisions or run a sweep on request.
---

# /ad-pause

The scheduled sweep runs at 09:00 America/New_York. It stores decisions in Postgres. Use the report tool in this
app with `APP_URL` and a Cloudflare Access service token. Set `AD_PAUSE_REPORT` to the absolute path of
`bin/pause-report.js`.

```sh
node "$AD_PAUSE_REPORT"
node "$AD_PAUSE_REPORT" --preview
node "$AD_PAUSE_REPORT" --full
node "$AD_PAUSE_REPORT" --run-id <number>
node "$AD_PAUSE_REPORT" --run
```

With no argument, read the latest sweep. Use `--preview` for the current synced data, `--full` for reasons or
`--run-id` for a past sweep. Use `--run` only when the user asks for a new sweep. It syncs Meta and can pause
ads if both deploy switches and the pause setting are on.

Check the selected conversion exists in imported history. Resume uses the manual write switch. Report a dry run
as a preview and leave the decision open.

Report how many ads were proposed, paused, skipped and failed. Include ads skipped for incomplete history.
If the launch date is too recent, set it to the actual launch date and sync again before previewing. Meta only
allows 37 months of history. Include the reason for any stale data and a link
to `/#pauser`. If no sweep has run, say so. If the tool fails, report the error without guessing the outcome.
Check unknown actions in the account. Never rerun a sweep to reconstruct a missing report.

Keep the report here for `--quiet`. Only post to an ads channel when the user has authorized that destination.
