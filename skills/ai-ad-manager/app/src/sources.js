"use strict";
const config = require("./config_store");
module.exports = {
  get raw() { return config.get("sources"); },
  get brand() { return this.raw.brand; },
  get META_CONVERSION() { return this.raw.meta.conversion_action; },
  get META_LAUNCH_DATE() { return this.raw.meta.launch_date || "1970-01-01"; },
};
