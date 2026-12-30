"use strict";

const api = require("@app/client/hubspot");
const config = require("./config_store");

function properties(object) {
  if (object === "contacts") return ["hs_analytics_first_url"];
  const h = config.get("sources").hubspot;
  return [...new Set(["dealname","amount","amount_in_home_currency","createdate","closedate","dealstage","hubspot_owner_id",
    "hs_is_closed_won","hs_is_closed_lost","utm_term","utm_campaign",h.first_source_field,h.source_field,
    h.qualified_date_field,...Object.values(h.display)].filter(Boolean))].sort();
}

async function missingFields() {
  const missing = [];
  for (const object of ["deals","contacts"]) {
    const names = new Set((await api.fields(object)).map(f => f.name));
    for (const key of properties(object)) if (!names.has(key)) missing.push(object + "." + key);
  }
  return missing;
}

module.exports = { connected:api.connected, fields:api.fields, deals:api.deals, contacts:api.contacts, properties, missingFields };
