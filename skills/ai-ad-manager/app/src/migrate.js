"use strict";

const { transaction, pool } = require("./database");
const SCHEMA = `
CREATE TABLE IF NOT EXISTS launches (
  id          BIGSERIAL PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  channel     TEXT NOT NULL,                     -- 'meta' | 'google'
  status      TEXT NOT NULL DEFAULT 'draft',     -- draft|pending_approval|pushing|approved|pushed|paused|failed
  ad_set_id   TEXT,                              -- existing ad set the creative drops into
  package     JSONB NOT NULL,                    -- launch-package JSON (staging tools, library push, clone)
  external_id TEXT,                              -- id Meta returns for the created (paused) ad
  error       TEXT
);

CREATE TABLE IF NOT EXISTS launch_events (
  id        BIGSERIAL PRIMARY KEY,
  launch_id BIGINT NOT NULL REFERENCES launches(id) ON DELETE CASCADE,
  at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor     TEXT,                                -- slack user id / 'system'
  action    TEXT NOT NULL,                       -- created|submitted|approved|pushed|activated|failed
  detail    JSONB
);

CREATE INDEX IF NOT EXISTS launches_status_idx ON launches (status);
CREATE INDEX IF NOT EXISTS launch_events_launch_idx ON launch_events (launch_id);

-- Lineage for "edit a launched ad" = versioned replace. Ad copy is immutable on
-- Meta/Google, so a copy edit creates a NEW launch (v2) that supersedes the old:
--   parent_id     → the launch this one replaces (set on the new v2)
--   superseded_by → the newer launch that replaced this one (set on the old v1)
-- When a launch with a parent_id is pushed live, the parent's ad is paused.
ALTER TABLE launches ADD COLUMN IF NOT EXISTS parent_id     BIGINT;
ALTER TABLE launches ADD COLUMN IF NOT EXISTS superseded_by BIGINT;

-- Retry lineage. A push can fail for a transient or fixable reason (Meta's 50-ad
-- ad-set cap, a rate limit, an expired token), so a failed launch can be re-queued
-- as a NEW pending launch. That is NOT a revision: parent_id drives "pause the old
-- ad + supersede it", and a retry replaces nothing that went live. retry_of records
-- the lineage without triggering that path.
ALTER TABLE launches ADD COLUMN IF NOT EXISTS retry_of      BIGINT;

-- Creative library — the central, queryable store creative agents write to
-- (replaces the scattered dated output folders). One row per creative concept.
-- Images live in object storage; only the durable keys are recorded here (there
-- is no ListObjects, so the DB is the index). A creative can later be PUSHED
-- (spawns a launch row) or sent to a designer for polish.
CREATE TABLE IF NOT EXISTS creatives (
  id           BIGSERIAL PRIMARY KEY,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  source       TEXT NOT NULL DEFAULT 'agent',     -- 'cron' | 'agent' | 'backfill'
  run_date     DATE,                              -- the creative generator run this belongs to
  run_slug     TEXT,                              -- dated-slug run id (carries the old naming forward)
  channel      TEXT NOT NULL DEFAULT 'meta',      -- 'meta' | 'google'
  name         TEXT NOT NULL,                     -- slug ad name
  status       TEXT NOT NULL DEFAULT 'stored',    -- stored|in_design|pushed|archived
  rank         INT,                               -- 1=built full, 2/3=scouted brief
  built        BOOLEAN NOT NULL DEFAULT false,    -- true once creative images exist (vs brief-only)
  audience     JSONB,                             -- {segment,dimension,winRatePct,avgWonAmount,n,evidence,
                                                  --  bestFitAudienceId,bestFitAudienceName,proposedNewAudience}
  angle        JSONB,                             -- {pain,compellingEvent,productTie,rationale}
  copy         JSONB,                             -- {primaryText,headline,description,cta,link}
  image_key    TEXT,                              -- single-image storage key
  image_keys   JSONB,                             -- { square, vertical, horizontal } storage keys
  editor       JSONB,                             -- {fatigue,aiTells,accuracy,verdict,notes}
  fingerprint  JSONB,                             -- diversity ledger: {concept,archetype,format,layout,
                                                  --  bgColor,accentColor,palette,audienceKey,angleKey,
                                                  --  theme,swing} — the design/message/target signature
                                                  --  used to HARD-gate design repeats + SOFT-score message
  design_url   TEXT,                              -- design link once sent for polish
  launch_id    BIGINT,                            -- the launch row created when pushed to a platform
  external_id  TEXT,                              -- platform ad id once live
  meta         JSONB                              -- catch-all: figma_url, source_folder, original_ad_id (backfill), previews
);
CREATE INDEX IF NOT EXISTS creatives_status_idx  ON creatives (status);
CREATE INDEX IF NOT EXISTS creatives_run_idx      ON creatives (run_date);
CREATE INDEX IF NOT EXISTS creatives_source_idx   ON creatives (source);

-- Diversity ledger column, added idempotently for tables created before it existed.
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS fingerprint JSONB;

-- The marketer's taste rail on our OWN creatives. A good/bad verdict on every batch
-- lost in prose is wasted; structured here it becomes training signal for the creative generator
-- (what a reviewer APPROVES is as informative as what they admire elsewhere). Reviewed
-- in the same weekly queue as the external references.
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS rating      TEXT;         -- null|good|bad
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS rating_note TEXT;         -- the "why", in the reviewer's words
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS rated_at    TIMESTAMPTZ;

-- Video creatives. The mp4s live in object storage like images do;
-- image_keys then holds one poster frame per size so every library card still
-- has a still to show. video_keys = { square, vertical, horizontal } (1:1, 9:16, 16:9).
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS media_type  TEXT NOT NULL DEFAULT 'image';  -- image|video
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS video_keys  JSONB;

-- ===========================================================================
-- REFERENCE LIBRARY (the "swipe file") — the fix for creative entropy.
--
-- The creative generator's design vocabulary was CLOSED (6 archetypes x 9 grounds x 2 fonts
-- x 5 layouts) and the editor hard-fails repeats against 30 days of history, so
-- each run consumed the most-distinct combinations and later runs got squeezed
-- into the leftovers — everything converged on the house style. These tables make
-- the vocabulary GROW from outside: harvested ads -> structural extraction ->
-- reviewer rating -> new sanctioned archetypes/layouts/textures.
-- ===========================================================================

-- The source pool. Growth stage is a GUIDELINE, not a gate:
-- earlier-stage companies are scrappier and more experimental, which is the
-- vocabulary we lack — but a later-stage or big consumer brand can still earn its
-- way in on novelty. Enforced as weight/stage_fit, never a hard exclusion.
-- Sources are NOT limited to SaaS: leading e-commerce brands are in scope,
-- especially for video mechanics.
CREATE TABLE IF NOT EXISTS reference_sources (
  id                BIGSERIAL PRIMARY KEY,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  name              TEXT NOT NULL,
  domain            TEXT,
  category          TEXT NOT NULL DEFAULT 'ecom-saas', -- ecom-saas|saas|ecommerce|
                                                       -- competitor|other (free text)
  growth_stage      TEXT,                              -- seed|series-a|series-b|series-c|
                                                       -- growth|enterprise|private|unknown
  stage_fit         INT,                               -- 0-100 soft fit score (higher = scrappier/closer to us)
  stage_verified_at TIMESTAMPTZ,                       -- stages move; re-verified by the monthly scout
  stage_source_url  TEXT,                              -- citable funding source (never asserted from memory)
  libraries         JSONB,                             -- {meta:{pageId,activeAds,checkedAt},linkedin:{},google:{}}
  status            TEXT NOT NULL DEFAULT 'active',    -- active|downweighted|no-ads|retired
  weight            NUMERIC NOT NULL DEFAULT 1.0,      -- harvest + vocabulary weighting
  video_first       BOOLEAN NOT NULL DEFAULT false,    -- true for the e-commerce/video lane
  enabled           BOOLEAN NOT NULL DEFAULT true,     -- competitors ship present-but-OFF
  notes             TEXT,
  last_harvested_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS reference_sources_name_idx ON reference_sources (lower(name));
CREATE INDEX IF NOT EXISTS reference_sources_status_idx ON reference_sources (status);

-- One row per harvested or dropped reference ad. NB the table is ad_references,
-- not references — REFERENCES is a reserved SQL keyword.
-- extraction holds STRUCTURE ONLY (mechanic, hierarchy, focal, hook shape). No
-- colors, type, logos, or copy are ever lifted into our vocabulary.
CREATE TABLE IF NOT EXISTS ad_references (
  id               BIGSERIAL PRIMARY KEY,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  source_id        BIGINT REFERENCES reference_sources(id) ON DELETE SET NULL,
  brand            TEXT,                                -- denormalised: swipe drops may have no source row
  origin           TEXT NOT NULL DEFAULT 'harvest',     -- harvest|swipe-slack|swipe-paste|swipe-url|swipe-folder
  channel          TEXT,                                -- meta|linkedin|google|tiktok|other
  external_ad_id   TEXT,
  permalink        TEXT,
  media_type       TEXT NOT NULL DEFAULT 'image',       -- image|video
  image_key        TEXT,                                -- still (or video poster) in object storage
  video_key        TEXT,
  frame_keys       JSONB,                               -- sampled video frames — Playwright seeks + screenshots,
                                                        -- since there is no ffmpeg on this machine
  duration_s       NUMERIC,
  ad_copy          JSONB,                               -- {primaryText,headline,description,cta} as scraped
  first_seen       DATE,
  last_seen        DATE,
  run_days         INT,                                 -- longevity = proxy for "it's working for them"
  extraction       JSONB,                               -- structural fingerprint (see swipe-file skill)
  rating           TEXT,                                -- null|good|bad
  rating_note      TEXT,                                -- the "why", in the reviewer's words — feeds the anti-pattern list
  rated_at         TIMESTAMPTZ,
  tags             TEXT[],
  stage_at_harvest TEXT,                                -- so the library doesn't rot as companies grow up
  run_slug         TEXT,
  status           TEXT NOT NULL DEFAULT 'new',         -- new|rated|archived
  meta             JSONB
);
CREATE INDEX IF NOT EXISTS ad_references_status_idx ON ad_references (status);
CREATE INDEX IF NOT EXISTS ad_references_rating_idx ON ad_references (rating);
CREATE INDEX IF NOT EXISTS ad_references_run_idx    ON ad_references (run_slug);
CREATE INDEX IF NOT EXISTS ad_references_source_idx ON ad_references (source_id);
-- Dedupe harvests: one row per (channel, platform ad id) when the id is known.
CREATE UNIQUE INDEX IF NOT EXISTS ad_references_dedupe_idx
  ON ad_references (channel, external_ad_id) WHERE external_ad_id IS NOT NULL;

-- The sanctioned-vocabulary set, and the approval queue that guards it.
-- Rule: a rated-good reference may add an ARCHETYPE, LAYOUT,
-- TEXTURE, CTA STYLE or SMALL ELEMENT immediately (auto=true, status='approved') —
-- that is where the entropy actually lives. A new BACKGROUND COLOR or TYPEFACE
-- lands 'pending' and waits for a human's explicit OK in the dashboard.
-- Hard brand locks (brand colors, typeface, naming rules) are enforced in the
-- creative skill and can never be proposed away.
CREATE TABLE IF NOT EXISTS style_proposals (
  id           BIGSERIAL PRIMARY KEY,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at   TIMESTAMPTZ,
  kind         TEXT NOT NULL,                    -- archetype|layout|texture|cta_style|
                                                 -- small_element|bg_color|typeface
  value        TEXT NOT NULL,                    -- vocabulary entry ('receipt-artifact', '#1B2A4A', 'Inter')
  label        TEXT,                             -- human-readable name for the UI
  spec         JSONB,                            -- how to execute it: {focal,hierarchy,whenToUse,notes}
  rationale    TEXT,                             -- why it earned a place
  reference_id BIGINT REFERENCES ad_references(id) ON DELETE SET NULL,  -- provenance
  auto         BOOLEAN NOT NULL DEFAULT false,   -- auto-approved class vs. needs a human
  status       TEXT NOT NULL DEFAULT 'pending',  -- pending|approved|rejected|retired
  used_count   INT NOT NULL DEFAULT 0            -- times shipped; keeps novelty honest
);
CREATE UNIQUE INDEX IF NOT EXISTS style_proposals_kind_value_idx
  ON style_proposals (kind, lower(value));
CREATE INDEX IF NOT EXISTS style_proposals_status_idx ON style_proposals (status);

-- ===========================================================================
-- PAUSE ENGINE (src/pauser.js) — audit trail for the automatic pauser.
--
-- The engine runs unattended and pauses ads by AD ID, including ads this app
-- never launched (most of the 180 active ads predate it or came from Ads
-- Manager). There is therefore no launch row to hang the history on, and the
-- existing launch_events table can't be reused — hence its own tables.
--
-- These rows are the ONLY record of why an ad was retired. Keep them forever:
-- "why is this paused?" is asked weeks later, and Meta's own activity log gives
-- no reasoning, just the state change.
-- ===========================================================================
CREATE TABLE IF NOT EXISTS pause_runs (
  id           BIGSERIAL PRIMARY KEY,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ,
  trigger      TEXT NOT NULL DEFAULT 'cron',   -- cron|manual|preview
  mode         TEXT NOT NULL DEFAULT 'dry-run',-- 'live' once PAUSER_LIVE + ACTUATOR_LIVE
  config       JSONB,                          -- the thresholds this run actually used
  totals       JSONB,                          -- {activeAds,proposed,deferred,spendFreed14,...}
  executed     INT NOT NULL DEFAULT 0,
  failed       INT NOT NULL DEFAULT 0,
  skipped      INT NOT NULL DEFAULT 0,
  digest_sent  BOOLEAN NOT NULL DEFAULT false,
  error        TEXT
);
CREATE INDEX IF NOT EXISTS pause_runs_started_idx ON pause_runs (started_at DESC);

CREATE TABLE IF NOT EXISTS pause_decisions (
  id           BIGSERIAL PRIMARY KEY,
  run_id       BIGINT NOT NULL REFERENCES pause_runs(id) ON DELETE CASCADE,
  at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  ad_id        TEXT NOT NULL,                  -- Meta ad id (NOT a launches.id)
  ad_name      TEXT,
  ad_set_id    TEXT,
  ad_set_name  TEXT,
  rule         TEXT NOT NULL,                  -- dead_clicks|peer_ctr|
                                               -- concept_no_conversions|active_cap
  reason       TEXT NOT NULL,                  -- the sentence shown in Slack + the UI
  metrics      JSONB,                          -- the numbers the rule fired on
  spend_14d    NUMERIC,
  conversions  NUMERIC,
  action       TEXT NOT NULL DEFAULT 'pause',  -- pause|resume
  executed     BOOLEAN NOT NULL DEFAULT false, -- false in dry-run or on skip/error
  dry_run      BOOLEAN NOT NULL DEFAULT true,
  skipped      TEXT,                           -- why nothing was sent to Meta
  error        TEXT,
  resumed_at   TIMESTAMPTZ,                    -- set when a human un-pauses it
  resumed_by   TEXT
);
CREATE INDEX IF NOT EXISTS pause_decisions_run_idx  ON pause_decisions (run_id);
CREATE INDEX IF NOT EXISTS pause_decisions_ad_idx   ON pause_decisions (ad_id);
CREATE INDEX IF NOT EXISTS pause_decisions_rule_idx ON pause_decisions (rule);

-- ===========================================================================
-- Google Ads agent.
--   google_ads_memory   standing notes the agent rewrites each run
--   google_ads_runs     one row per daily (or manual) agent session + trace
--   google_ads_actions  every write-tool attempt, blocked or applied
-- ===========================================================================
CREATE TABLE IF NOT EXISTS google_ads_memory (
  client_key  TEXT NOT NULL,
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT google_ads_memory_pkey PRIMARY KEY (client_key, key)
);

CREATE TABLE IF NOT EXISTS google_ads_runs (
  id           TEXT PRIMARY KEY,
  client_key   TEXT NOT NULL,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ,
  dry_run      BOOLEAN NOT NULL,
  status       TEXT NOT NULL,
  report       TEXT,
  messages     JSONB NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX IF NOT EXISTS google_ads_runs_client_started_idx ON google_ads_runs (client_key, started_at);

CREATE TABLE IF NOT EXISTS google_ads_actions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_key  TEXT NOT NULL,
  run_id      TEXT NOT NULL,
  tool        TEXT NOT NULL,
  input       JSONB NOT NULL,
  result      JSONB NOT NULL,
  dry_run     BOOLEAN NOT NULL,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS google_ads_actions_run_idx ON google_ads_actions (run_id);
-- Approval and undo history belongs to the customer that made the change.
--   review_status  NULL = normal write · 'pending' = waiting for approval ·
--                  'approved' / 'rejected' once a human decides
--   undone_at / undo_result  set when an applied change was reversed
ALTER TABLE google_ads_actions ADD COLUMN IF NOT EXISTS customer_id TEXT;
-- Older records can only be assigned when the result identifies the account.
UPDATE google_ads_actions SET customer_id=substring(
  coalesce(result#>>'{resourceNames,0}', result#>>'{detail,budgetResources,testing}', input->>'resourceName')
  FROM '^customers/([0-9]{10})/')
WHERE customer_id IS NULL AND coalesce(result#>>'{resourceNames,0}',
  result#>>'{detail,budgetResources,testing}',input->>'resourceName') ~ '^customers/[0-9]{10}/';
ALTER TABLE google_ads_actions ADD COLUMN IF NOT EXISTS review_status TEXT;
ALTER TABLE google_ads_actions ADD COLUMN IF NOT EXISTS resolved_at   TIMESTAMPTZ;
ALTER TABLE google_ads_actions ADD COLUMN IF NOT EXISTS undone_at     TIMESTAMPTZ;
ALTER TABLE google_ads_actions ADD COLUMN IF NOT EXISTS undo_result   JSONB;
CREATE INDEX IF NOT EXISTS google_ads_actions_created_idx ON google_ads_actions (client_key, created_at);

-- ===========================================================================
-- Core-campaign automations (src/gcore.js). The daily job records
-- alerts + negative-keyword PROPOSALS here; nothing reaches Google until a person
-- approves a proposal (one-click digest link → /gads-core.html).
--   gcore_runs       one row per daily run: alerts, weekly recs, stats
--   gcore_negatives  every proposed negative and what happened to it. Kept
--                    forever: a rejected term is never re-proposed, and "why is
--                    this query blocked?" gets asked months later.
-- ===========================================================================
CREATE TABLE IF NOT EXISTS gcore_runs (
  id           BIGSERIAL PRIMARY KEY,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ,
  trigger      TEXT NOT NULL DEFAULT 'cron',
  batch_key    TEXT NOT NULL,                  -- secret in the one-click approve link
  alerts       JSONB NOT NULL DEFAULT '[]'::jsonb,
  weekly       JSONB,                          -- Mondays only
  stats        JSONB,
  error        TEXT
);
CREATE INDEX IF NOT EXISTS gcore_runs_started_idx ON gcore_runs (started_at DESC);

CREATE TABLE IF NOT EXISTS gcore_negatives (
  id             BIGSERIAL PRIMARY KEY,
  run_id         BIGINT NOT NULL REFERENCES gcore_runs(id) ON DELETE CASCADE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  campaign_id    TEXT NOT NULL,
  campaign_name  TEXT,
  term           TEXT NOT NULL,
  match_type     TEXT NOT NULL,                -- EXACT | PHRASE
  klass          TEXT NOT NULL,                -- junk | competitor | review
  reason         TEXT NOT NULL,
  metrics        JSONB,
  status         TEXT NOT NULL DEFAULT 'pending', -- pending|applied|rejected|failed|undone
  resource_name  TEXT,                         -- campaignCriteria resource, for undo
  decided_at     TIMESTAMPTZ,
  decided_by     TEXT,
  error          TEXT
);
CREATE INDEX IF NOT EXISTS gcore_negatives_run_idx ON gcore_negatives (run_id);
CREATE INDEX IF NOT EXISTS gcore_negatives_status_idx ON gcore_negatives (status);

-- Single-use CSRF states for the public /api/reddit/callback (15-min TTL).
CREATE TABLE IF NOT EXISTS reddit_oauth_states (
  state      TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_config (
  name text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), updated_by text
);
CREATE TABLE IF NOT EXISTS ad_accounts (
  source text PRIMARY KEY, account text NOT NULL, zone text
);
CREATE TABLE IF NOT EXISTS job_leases (
  name text PRIMARY KEY, owner uuid NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS ad_actions (
  id bigserial PRIMARY KEY, source text NOT NULL, account text NOT NULL, scope text NOT NULL,
  path text NOT NULL, payload jsonb, status text NOT NULL DEFAULT 'sending',
  created_at timestamptz DEFAULT now(), settled_at timestamptz, result jsonb, reviewed_by text
);
ALTER TABLE ad_actions ADD COLUMN IF NOT EXISTS budget_before jsonb;
ALTER TABLE ad_actions ADD COLUMN IF NOT EXISTS launch_id bigint;
ALTER TABLE ad_actions ADD COLUMN IF NOT EXISTS target_id text;
ALTER TABLE ad_actions ADD COLUMN IF NOT EXISTS negative_id bigint;
ALTER TABLE ad_accounts ADD COLUMN IF NOT EXISTS currency text;
CREATE INDEX IF NOT EXISTS launch_actions ON ad_actions(launch_id);
CREATE UNIQUE INDEX IF NOT EXISTS one_send ON ad_actions(source,account) WHERE status IN ('sending','unknown');
CREATE TABLE IF NOT EXISTS paid_runs (
  id bigserial PRIMARY KEY, kind text NOT NULL, status text DEFAULT 'running', usd float8 NOT NULL DEFAULT 0,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
);
ALTER TABLE paid_runs ADD COLUMN IF NOT EXISTS reserved float8 NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS sync_state (
  source text, account text, report text, last_success timestamptz, last_error text, newest_day date,
  PRIMARY KEY(source,account,report)
);
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS available text[];
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS first_day date;
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS complete_day date;
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS last_full timestamptz;
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS properties text;
CREATE TABLE IF NOT EXISTS report_rows (
  source text, account text, report text, day date, key text, data jsonb NOT NULL,
  PRIMARY KEY(source,account,report,day,key)
);
CREATE TABLE IF NOT EXISTS setting_changes (
  source text, account text, report text, key text, changed_at timestamptz DEFAULT now(),
  previous jsonb, current_value jsonb
);
CREATE INDEX IF NOT EXISTS meta_objects ON report_rows(source,account,report,(data->>'id'))
  WHERE source='meta' AND report IN ('campaigns','adSets','ads');
CREATE OR REPLACE VIEW synced AS SELECT r.*,a.zone FROM report_rows r JOIN ad_accounts a USING(source,account);
`;

// Old terms outside the next sync window still count for decisions.
async function backfillWords(db) {
  const wordKey = require("./words");
  for (;;) {
    const {rows} = await db.query(`SELECT account,day::text,key,data->>'searchTerm' term FROM report_rows
      WHERE source='google' AND report='searchTermDays' AND NOT data ? 'searchWords' LIMIT 1000`);
    if (!rows.length) return;
    const values = rows.map(({account,day,key,term})=>({account,day,key,words:wordKey(term)}));
    await db.query(`UPDATE report_rows r SET data=jsonb_set(r.data,'{searchWords}',to_jsonb(i.words))
      FROM jsonb_to_recordset($1::jsonb) i(account text,day date,key text,words text)
      WHERE r.source='google' AND r.report='searchTermDays' AND (r.account,r.day,r.key)=(i.account,i.day,i.key)`,
      [JSON.stringify(values)]);
  }
}

async function migrate() {
  await transaction(async db => {
    await db.query("SELECT pg_advisory_xact_lock(88012)");
    const ddl = SCHEMA + require("fs").readFileSync(require.resolve("./reports.sql"), "utf8");
    await (db.exec ? db.exec(ddl) : db.query(ddl));
    await backfillWords(db);
  });
}

module.exports = { migrate };
if (require.main === module) migrate().finally(() => pool.end());
