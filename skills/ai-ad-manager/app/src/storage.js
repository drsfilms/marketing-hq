"use strict";

const files = require("@app/client/files");
const { isStorageKey, isMediaContentType } = require("./guards");
const { pipeline } = require("node:stream/promises");
const { Readable } = require("node:stream");

function keyFor({ prefix = "creatives", name = "creative", size = "", ext = "png" } = {}) {
  const clean = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
      .slice(0, 60);
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const parts = [clean(name), clean(size)].filter(Boolean).join("-");
  return `${prefix}/${token}-${parts || "creative"}.${ext.replace(/[^a-z0-9]/gi, "")}`;
}


function check(key) {
  if (!isStorageKey(key) || key.split("/").some(s => !s || s === ".")) throw new Error("Bad media key");
  return key;
}

async function media(req,res,key) {
  const file = await files.open(check(key), { range:req.headers.range });
  if (!file) return res.sendStatus(404);
  res.status(file.status);
  for (const h of ["content-length","accept-ranges","content-range","content-type"]) {
    if (file.headers.has(h)) res.set(h,file.headers.get(h));
  }
  res.set("Content-Security-Policy","default-src 'none'; sandbox");
  res.set("X-Content-Type-Options","nosniff");
  if (!file.body) return res.end();
  await pipeline(Readable.fromWeb(file.body),res);
}

async function upload(req) {
  const key = check(req.params[0]);
  const type = req.headers["content-type"];
  const { op,id,n } = req.query;
  if (op==="join") {
    if (!Array.isArray(req.body.parts) || !id) throw new Error("Missing parts");
    return { key:await files.joinParts(key,id,req.body.parts) };
  }
  if (!isMediaContentType(type)) throw new Error("Upload an image or video");
  if (op==="start") return { id:await files.startParts(key,type) };
  if(!op && type.startsWith("video/")) {
    const upload = await files.startParts(key,type);
    const parts = [];
    let buffer = Buffer.alloc(0);
    try {
      const size = 8 * 1024 * 1024;
      for await (const chunk of req) {
        buffer = Buffer.concat([buffer,chunk]);
        while(buffer.length >= size) {
          parts.push(await files.putPart(key,upload,parts.length+1,buffer.subarray(0,size)));
          buffer=buffer.subarray(size);
        }
      }
      if(buffer.length) parts.push(await files.putPart(key,upload,parts.length+1,buffer));
      return {key:await files.joinParts(key,upload,parts)};
    } catch(e) {
      await files.dropParts(key,upload).catch(()=>{});
      throw e;
    }
  }
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 90000000) throw new Error("Use parts above 90 MB");
    parts.push(chunk);
  }
  const data = Buffer.concat(parts);
  if (op==="part" && id) return files.putPart(key,id,Number(n),data);
  if (op) throw new Error("Bad upload operation");
  return { key:await files.put(key,data,type) };
}
async function shared(key,fn) {
  check(key);
  try { return await fn(await files.share(key)); }
  finally { await files.unshare(key); }
}
module.exports = { configured:()=>true,keyFor,upload,media,shared,uploadUrl:key=>"/api/uploads/"+check(key),
  share:key=>files.share(check(key)),putObject:files.put,deleteObject:files.remove,
  getObjectBuffer:key=>files.get(key.startsWith("_healthcheck/") ? key : check(key)) };
