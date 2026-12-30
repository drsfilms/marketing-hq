import type { Migration } from "kysely";
import * as m0001 from "./0001_init";
import * as m0002 from "./0002_tam";
import * as m0003 from "./0003_reserved";
import * as m0004 from "./0004_account_requests";
import * as m0005 from "./0005_instagram_followers";
import * as m0006 from "./0006_factors";
import * as m0007 from "./0007_crm_lifecycle";
import * as m0008 from "./0008_crm_contact_owner";
import * as m0009 from "./0009_prospect_sources";
import * as m0010 from "./0010_crm_deal_competitor";
import * as m0011 from "./0011_call_intel_store_hires";
import * as m0012 from "./0012_ad_impressions";
import * as m0013 from "./0013_ad_audience_sync";
import * as m0014 from "./0014_lost_reasons_pain_tags";
import * as m0015 from "./0015_integration_gaps";
import * as m0016 from "./0016_account_alias_of";
import * as m0017 from "./0017_why_now_stored";
import * as m0018 from "./0018_provider_runs_job_idx";
import * as m0019 from "./0019_hubspot_pushes";
import * as m0020 from "./0020_drop_hubspot_pushes";
import * as m0021 from "./0021_account_opener";
import * as m0022 from "./0022_fresh_data_and_flags";
import * as m0023 from "./0023_api_key_scopes";
import * as m0024 from "./0024_spend_reservations";
import * as m0025 from "./0025_hubspot_mirror";

// Every migration by name, in order. They are listed here, not read from the folder, because the built server cannot
// import a loose .ts file. A new migration needs a line here; a test compares this list with the folder.
export const MIGRATIONS: Record<string, Migration> = {
  "0001_init": m0001,
  "0002_tam": m0002,
  "0003_reserved": m0003,
  "0004_account_requests": m0004,
  "0005_instagram_followers": m0005,
  "0006_factors": m0006,
  "0007_crm_lifecycle": m0007,
  "0008_crm_contact_owner": m0008,
  "0009_prospect_sources": m0009,
  "0010_crm_deal_competitor": m0010,
  "0011_call_intel_store_hires": m0011,
  "0012_ad_impressions": m0012,
  "0013_ad_audience_sync": m0013,
  "0014_lost_reasons_pain_tags": m0014,
  "0015_integration_gaps": m0015,
  "0016_account_alias_of": m0016,
  "0017_why_now_stored": m0017,
  "0018_provider_runs_job_idx": m0018,
  "0019_hubspot_pushes": m0019,
  "0020_drop_hubspot_pushes": m0020,
  "0021_account_opener": m0021,
  "0022_fresh_data_and_flags": m0022,
  "0023_api_key_scopes": m0023,
  "0024_spend_reservations": m0024,
  "0025_hubspot_mirror": m0025,
};
