CREATE SCHEMA IF NOT EXISTS google;
CREATE OR REPLACE VIEW google.campaign_history AS SELECT data->>'id' id,data->>'name' name,data->>'status' status,
  data->>'channelType' advertising_channel_type,data FROM synced WHERE source='google' AND report='campaigns';
CREATE OR REPLACE VIEW google.ad_group_history AS SELECT data->>'id' id,data->>'campaignId' campaign_id,
  data->>'name' name,data->>'status' status FROM synced WHERE source='google' AND report='adGroups';
CREATE OR REPLACE VIEW google.campaign_budget_history AS SELECT c.data->>'budgetId' id,c.id campaign_id,
  coalesce(b.data->>'amount',c.data->>'budgetAmount')::numeric*1e6 amount_micros
  FROM google.campaign_history c LEFT JOIN synced b ON b.source='google' AND b.report='budgets' AND b.data->>'id'=c.data->>'budgetId';
CREATE OR REPLACE VIEW google.criteria AS SELECT report,data->>'criterionId' id,data->>'campaignId' campaign_id,
  data->>'adGroupId' ad_group_id,data->>'text' keyword_text,data->>'matchType' keyword_match_type,
  coalesce((data->>'negative')::boolean,true) negative,data->>'status' status
  FROM synced WHERE source='google' AND report IN ('keywords','campaignNegatives','sharedNegatives');
CREATE OR REPLACE VIEW google.ad_group_criterion_history AS SELECT * FROM google.criteria WHERE report='keywords';
CREATE OR REPLACE VIEW google.campaign_criterion_history AS SELECT * FROM google.criteria WHERE report='campaignNegatives';
CREATE OR REPLACE VIEW google.stats AS SELECT report,day AS date,data->>'campaignId' campaign_id,data->>'adGroupId' ad_group_id,
  data->>'searchTerm' search_term,data->>'unexpandedFinalUrl' unexpanded_final_url,data->>'adNetworkType' ad_network_type,
  coalesce((data->>'cost')::numeric,0)*1e6 cost_micros,coalesce((data->>'clicks')::numeric,0) clicks,
  coalesce((data->>'impressions')::numeric,0) impressions,coalesce((data->>'conversions')::numeric,0) conversions,
  data->>'campaignName' campaign_name,(data->>'searchWords') COLLATE "C" search_words FROM synced WHERE source='google';
CREATE OR REPLACE VIEW google.campaign_stats AS SELECT campaign_id id,* FROM google.stats WHERE report='campaignDays';
CREATE OR REPLACE VIEW google.ad_group_stats AS SELECT ad_group_id id,* FROM google.stats WHERE report='adGroupDays';
CREATE OR REPLACE VIEW google.search_term_stats AS SELECT * FROM google.stats WHERE report='searchTermDays';
CREATE OR REPLACE VIEW google.landing_page_stats AS SELECT * FROM google.stats WHERE report='landingPageDays';
CREATE OR REPLACE VIEW meta_stats AS SELECT report,day,data->>'campaign_name' campaign_name,data->>'ad_id' ad_id,
  (data->>'spend')::numeric spend,(data->>'impressions')::numeric impressions,(data->>'reach')::numeric reach,
  (data->>'inline_link_clicks')::numeric clicks,data->'actions' actions, (now() AT TIME ZONE zone)::date today,
  data->>'ad_name' ad_name,data->>'campaign_id' campaign_id FROM synced WHERE source='meta' AND report IN ('campaignDays','adDays');
