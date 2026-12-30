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

const { exclusive } = require("./database");
async function upload(req) {
  const key = check(req.params[0]);
  return exclusive("upload-"+key, async()=>{
    const existing = await files.open(key,{range:"bytes=0-0"});
    if (existing) {
      await existing.body?.cancel();
      throw new Error("File already exists. Upload with a new key.");
    }
    return uploadNew(req);
  });
}

async function uploadNew(req) {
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
const share = key => exclusive("share-"+check(key),()=>files.share(key));
async function shared(key,fn) {
  return exclusive("share-"+check(key),async()=>{
    // The client reuses a previously published link.
    const published = await files.get("shared/"+key+".json");
    const url = await files.share(key);
    try { return await fn(url); }
    finally { if (!published) await files.unshare(key); }
  });
}

async function stage(pkg) {
  if (pkg.images || pkg.imageUrl) {
    const copy = async url=>{
      const {body,contentType} = await require("./safe_fetch").safeFetchImage(url,{maxBytes:15*1024*1024});
      const key = keyFor({name:pkg.name,ext:contentType?.split("/")[1] || "png"});
      await files.put(key,body,contentType);
      return key;
    };
    delete pkg.videoKeys;
    delete pkg.metaVideos;
    delete pkg.videoCheck;
    if (pkg.mediaType==="video") pkg.mediaType="image";
    delete pkg.imageKey;
    delete pkg.imageKeys;
    if (pkg.images) {
      pkg.imageKeys = {};
      for (const size of ["square","vertical","horizontal"])
        if (pkg.images[size]) pkg.imageKeys[size]=await copy(pkg.images[size]);
    } else pkg.imageKey = await copy(pkg.imageUrl);
    delete pkg.images;
    delete pkg.imageUrl;
  }
  pkg.files = await hashes(pkg);
}
async function hashes(pkg) {
  const keys = [pkg.imageKey,...Object.values(pkg.imageKeys||{}),...Object.values(pkg.videoKeys||{})];
  const out = {};
  for (const key of [...new Set(keys.filter(Boolean))].sort()) {
    const file = await files.open(check(key));
    if (!file?.body) throw Error("Missing media file "+key);
    const hash = require("node:crypto").createHash("sha256");
    for await (const chunk of file.body) hash.update(chunk);
    out[key] = hash.digest("hex");
  }
  return out;
}
async function verify(pkg) {
  const current = await hashes(pkg);
  if (pkg.imageUrl || pkg.images || Object.keys(current).some(key=>pkg.files?.[key]!==current[key]))
    throw Error("Media changed. Stage a new launch.");
}
module.exports = { configured:()=>true,keyFor,upload,media,shared,uploadUrl:key=>"/api/uploads/"+check(key),
  share,stage,verify,putObject:files.put,deleteObject:files.remove,
  getObjectBuffer:key=>files.get(key.startsWith("_healthcheck/") ? key : check(key)) };
