"use strict";
const { pool } = require("./database");
const config = require("./config_store");
const {today,shift}=require("./sync");

const micros = n => n == null ? undefined : Math.round(n * 1e6);
const textAssets = values => values?.map(text=>({text}));

// Keep the row shape used by the agent. Rows are already split by day.
function row(report,d) {
  const keyword={text:d.text,matchType:d.matchType};
  const criterion={criterionId:d.criterionId,status:d.status,negative:d.negative,systemServingStatus:d.systemServingStatus,approvalStatus:d.approvalStatus,keyword,qualityInfo:{qualityScore:d.qualityScore}};
  return {
    campaign:report==="campaigns" ? {...d,targetImpressionShare:d.impressionShareLocation && {
      location:d.impressionShareLocation,locationFractionMicros:micros(d.impressionShareFraction),
      cpcBidCeilingMicros:micros(d.cpcBidCeiling)}} : {id:d.campaignId,name:d.campaignName},
    campaignBudget:{amountMicros:micros(d.budgetAmount)},
    adGroup:{id:d.adGroupId,name:d.adGroupName,status:d.adGroupStatus},
    adGroupAd:{status:d.status,ad:{id:d.adId||d.id,finalUrls:d.finalUrls,
      responsiveSearchAd:{headlines:textAssets(d.headlines),descriptions:textAssets(d.descriptions)}}},
    adGroupCriterion:criterion,campaignCriterion:criterion,
    sharedSet:{name:d.sharedSetName,type:d.type,memberCount:d.memberCount},
    searchTermView:{searchTerm:d.searchTerm,status:d.status},
    segments:{date:d.date,conversionActionName:d.conversionActionName,keyword:{info:{text:d.keyword,matchType:d.matchType}}},
    metrics:{costMicros:micros(d.cost),clicks:d.clicks,impressions:d.impressions,conversions:d.conversions,allConversions:d.allConversions},
  };
}

async function read(report,{ids,start,end,group}={}) {
  const {rows}=await pool.query(`SELECT data FROM synced WHERE source='google' AND report=$1
    AND ($2::text[] IS NULL OR (CASE WHEN report='campaigns' THEN data->>'id' ELSE data->>'campaignId' END)=ANY($2::text[]))
    AND (day=date '1970-01-01' OR day BETWEEN $3 AND $4)
    AND ($5::text IS NULL OR (data->>'adGroupId'=$5 AND data->>'status'='ENABLED'))`,
    [report,ids||null,start||null,end||null,group||null]);
  const seen=new Set(),results=[];
  for(const {data} of rows){
    if(report==="sharedNegatives"){
      const key=data.campaignId+"/"+data.sharedSetId;
      if(seen.has(key))continue;
      seen.add(key);
    }
    results.push(row(report,data));
  }
  return results;
}
module.exports={read,isoDaysAgo:days=>shift(today(config.zone("google")),-days)};

const objects=(report,key,value)=>require("./sync").objects("google",report,key,value);
async function listCampaigns(){
  return (await objects("campaigns")).map(c=>({id:c.id,name:c.name,status:c.status,
    channelType:c.channelType,biddingStrategy:c.biddingStrategyType}));
}
async function listAdGroups(id){
  const [groups,campaigns]=await Promise.all([objects("adGroups",id?"campaignId":null,id),listCampaigns()]);
  const byId=new Map(campaigns.map(c=>[c.id,c]));
  return groups.filter(g=>byId.has(g.campaignId)).map(g=>({id:g.id,name:g.name,status:g.status,
    type:g.type,campaign:byId.get(g.campaignId)}));
}
async function listAdsInAdGroup(id){
  return (await objects("ads","adGroupId",id)).map(ad=>({id:ad.id,name:ad.name,type:ad.type,status:ad.status,
    link:ad.finalUrls?.[0]||null,headlines:ad.headlines,descriptions:ad.descriptions,
    path1:ad.path1||null,path2:ad.path2||null,finalUrlSuffix:ad.finalUrlSuffix||null,clonable:ad.type==="RESPONSIVE_SEARCH_AD"}));
}
async function listKeywords(id){
  return (await objects("keywords","adGroupId",id)).map(({text,matchType,negative,status})=>({text,matchType,negative,status}));
}
Object.assign(module.exports,{listCampaigns,listAdGroups,listAdsInAdGroup,listKeywords});
