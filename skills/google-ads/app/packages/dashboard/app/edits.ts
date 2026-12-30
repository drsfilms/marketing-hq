export function editSetting(edits: Record<string, string | boolean>, path: string, value: string | boolean) {
  const next = { ...edits, [path]: value };
  if (path === "campaigns.testing_campaign_id") next["seed.testing_ad_group_id"] = "";
  return next;
}
