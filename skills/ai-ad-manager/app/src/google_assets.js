"use strict";
const {google} = require("./platforms");
const {pool} = require("./database");

async function assetLinks(account) {
  const rows = await google.search(account,
    `SELECT campaign.id, campaign.name, campaign.status, asset_group.id, asset_group.name, asset_group.status, asset_group_asset.field_type,
            asset_group_asset.performance_label, asset_group_asset.status,
            asset.id, asset.name, asset.type, asset.text_asset.text,
            asset.image_asset.full_size.url, asset.image_asset.full_size.width_pixels,
            asset.image_asset.full_size.height_pixels,
            asset.youtube_video_asset.youtube_video_id, asset.youtube_video_asset.youtube_video_title
     FROM asset_group_asset
     WHERE asset_group_asset.status != 'REMOVED'`
  );
  return rows.map(r => ({
    id: [r.assetGroup.id,r.asset.id,r.assetGroupAsset.fieldType].join("/"),
    name: r.asset.name, status: r.assetGroupAsset.status, campaignId: r.campaign.id, raw: r,
  }));
}

async function assetGroupDays(account,{start,end}) {
  const rows = await google.search(account,`SELECT campaign.id, asset_group.id, asset_group.name,
      asset_group.status, asset_group.ad_strength, segments.date, metrics.impressions, metrics.clicks,
      metrics.cost_micros, metrics.conversions, metrics.conversions_value
    FROM asset_group WHERE asset_group.status != 'REMOVED'
      AND segments.date BETWEEN '${start}' AND '${end}'`);
  return rows.map(r=>({ campaignId:r.campaign.id, assetGroup:r.assetGroup, assetGroupId:r.assetGroup.id,
    date:r.segments.date, metrics:r.metrics }));
}

async function videoAds(account) {
  const search = q => google.search(account,q);
  const dg = await search(
    `SELECT campaign.id, campaign.name, campaign.status, ad_group.id, ad_group.name,
            ad_group.status, ad_group_ad.status, ad_group_ad.ad.id, ad_group_ad.ad.name,
            ad_group_ad.ad.type,
            ad_group_ad.ad.demand_gen_video_responsive_ad.videos,
            ad_group_ad.ad.video_responsive_ad.videos
     FROM ad_group_ad
     WHERE campaign.advertising_channel_type IN ('DEMAND_GEN', 'VIDEO')
       AND ad_group_ad.status != 'REMOVED'`
  );
  const ids = new Set();
  for (const r of dg) {
    const ad = r.adGroupAd?.ad || {};
    for (const v of [...(ad.demandGenVideoResponsiveAd?.videos || []), ...(ad.videoResponsiveAd?.videos || [])]) {
      if (/^customers\/\d+\/assets\/\d+$/.test(v.asset)) ids.add(v.asset);
    }
  }
  const assetInfo = {};
  if (ids.size) {
    const list = [...ids].map((a) => `'${a}'`).join(",");
    const rows = await search(
      `SELECT asset.resource_name, asset.id, asset.name,
              asset.youtube_video_asset.youtube_video_id, asset.youtube_video_asset.youtube_video_title
       FROM asset WHERE asset.resource_name IN (${list})`
    );
    for (const r of rows) assetInfo[r.asset.resourceName] = r.asset;
  }
  return dg.map(r=>({
    id:r.adGroupAd.ad.id, adGroupId:r.adGroup.id, campaignId:r.campaign.id,
    name:r.adGroupAd.ad.name, status:r.adGroupAd.status, raw:r,
    videos:[...(r.adGroupAd.ad.demandGenVideoResponsiveAd?.videos || []), ...(r.adGroupAd.ad.videoResponsiveAd?.videos || [])]
      .map(v=>assetInfo[v.asset]).filter(Boolean),
  }));
}

async function listPmaxAssets(campaignId,from,to) {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (!iso.test(from) || !iso.test(to) || from>to) throw new Error("Choose a date range in YYYY-MM-DD");
  const sync = require("./sync");
  const links = await sync.objects("google","assetLinks","campaignId",campaignId);
  const {rows:groups} = await pool.query(`SELECT (array_agg(data->'assetGroup' ORDER BY day DESC))[1] AS "assetGroup",
    jsonb_build_object('impressions',sum((data->'metrics'->>'impressions')::bigint)::text,
      'clicks',sum((data->'metrics'->>'clicks')::bigint)::text,
      'costMicros',sum((data->'metrics'->>'costMicros')::bigint)::text,
      'conversions',sum((data->'metrics'->>'conversions')::numeric),
      'conversionsValue',sum((data->'metrics'->>'conversionsValue')::numeric)) AS metrics
    FROM synced WHERE source='google' AND report='assetGroupDays'
      AND data->>'campaignId'=$1 AND day BETWEEN $2 AND $3 GROUP BY data->>'assetGroupId'`,[campaignId,from,to]);
  return {groups,assets:links.map(l=>l.raw),freshness:await sync.freshness("google",["assetLinks","assetGroupDays"])};
}

async function listVideoAssets() {
  const sync = require("./sync");
  const links = await sync.objects("google","assetLinks");
  const pmax = links.map(r=>r.raw).filter(r=>r.asset.type==="YOUTUBE_VIDEO");
  const videos = await sync.objects("google","videoAds");
  const dg = videos.map(r=>r.raw);
  const assetInfo = Object.fromEntries(videos.flatMap(r=>r.videos.map(a=>[a.resourceName,a])));
  const vid = (a) => ({
    assetId: a?.id || null,
    assetName: a?.name || null,
    youtubeId: a?.youtubeVideoAsset?.youtubeVideoId || null,
    youtubeTitle: a?.youtubeVideoAsset?.youtubeVideoTitle || null,
  });
  return {
    freshness:await sync.freshness("google",["assetLinks","videoAds"]),
    pmax: pmax.map((r) => ({
      campaign: r.campaign?.name, campaignStatus: r.campaign?.status,
      assetGroup: r.assetGroup?.name, assetGroupStatus: r.assetGroup?.status,
      linkStatus: r.assetGroupAsset?.status, ...vid(r.asset),
    })),
    demandGen: dg.flatMap((r) => {
      const ad = r.adGroupAd?.ad || {};
      const vids = [...(ad.demandGenVideoResponsiveAd?.videos || []), ...(ad.videoResponsiveAd?.videos || [])];
      return vids.map((v) => ({
        campaign: r.campaign?.name, campaignStatus: r.campaign?.status,
        adGroup: r.adGroup?.name, adGroupStatus: r.adGroup?.status,
        ad: ad.name || ad.id, adType: ad.type, adStatus: r.adGroupAd?.status,
        ...vid(assetInfo[v.asset]),
      }));
    }),
  };
}

module.exports = {assetLinks,assetGroupDays,videoAds,listVideoAssets,listPmaxAssets};
