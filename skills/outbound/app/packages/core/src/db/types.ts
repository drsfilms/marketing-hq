import type { OutboundActivityTable, OutboundCampaignsTable, OutboundRunsTable, OutboundThreadsTable } from "../outbound/tables";

export interface Database {
  outbound_campaigns: OutboundCampaignsTable;
  outbound_threads: OutboundThreadsTable;
  outbound_activity: OutboundActivityTable;
  outbound_runs: OutboundRunsTable;
}
