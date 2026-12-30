"use strict";

// Tests replace these methods before loading the server.
exports.meta = { ...require("@app/client/meta-ads") };
// The picker also needs the ad preview and copy.
exports.meta.ads = id => exports.meta.all(exports.meta.account(id)+"/ads",{
  fields:"id,name,status,effective_status,created_time,updated_time,campaign_id,adset_id,"+
    "creative{id,thumbnail_url,image_url,object_story_spec{link_data{message,name,picture}}}",limit:200,
});
exports.google = { ...require("@app/client/google-ads") };
exports.ai = { ...require("@app/client"), ...require("@app/client/images") };
