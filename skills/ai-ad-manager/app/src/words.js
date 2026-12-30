"use strict";

// Keep combining marks. Many scripts need them even after NFC.
module.exports = text => String(text ?? "").normalize("NFC").toLowerCase()
  .normalize("NFC").replace(/[^\p{L}\p{M}\p{N}]+/gu," ").trim();
