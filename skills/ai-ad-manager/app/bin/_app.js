"use strict";

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

function appUrl({ optional } = {}) {
  if (optional && !process.env.APP_URL) return null;
  if (!process.env.APP_URL) throw new Error("Set APP_URL");
  const url = new URL(process.env.APP_URL);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Use an HTTPS app URL");
  return url.origin;
}

async function request(method, path, body, type = "application/json") {
  const url = new URL(path, appUrl());
  if (url.origin !== appUrl()) throw new Error("Unexpected upload host");
  const { CF_ACCESS_CLIENT_ID:id, CF_ACCESS_CLIENT_SECRET:secret } = process.env;
  if (!id || !secret) throw new Error("Set both Cloudflare Access service token variables");
  const response = await fetch(url, { method, body, redirect:"error", headers:{
    "CF-Access-Client-Id":id, "CF-Access-Client-Secret":secret, "Content-Type":type,
  } });
  if (!response.ok) throw new Error(method+" "+url.pathname+" failed ("+response.status+")");
  return response.json();
}

async function sendFile(path, file, type) {
  const size = 16 * 1024 * 1024;
  if (!type.startsWith("video/") && fs.statSync(file).size <= size) return request("PUT",path,fs.readFileSync(file),type);
  const { id } = await request("PUT",path+"?op=start",undefined,type);
  const parts = [], suffix = "&id="+encodeURIComponent(id);
  for await (const chunk of fs.createReadStream(file,{highWaterMark:size})) {
    parts.push(await request("PUT",path+"?op=part"+suffix+"&n="+(parts.length+1),chunk,type));
  }
  return request("PUT",path+"?op=join"+suffix,JSON.stringify({parts}));
}

// Keep the existing scripts synchronous. Credentials stay out of arguments.
function call(method,path,body) {
  return JSON.parse(execFileSync(process.execPath,[__filename],{
    input:JSON.stringify({method,path,body}),encoding:"utf8",maxBuffer:64*1024*1024,
  }));
}
if (require.main === module) {
  const { method,path,body } = JSON.parse(fs.readFileSync(0,"utf8"));
  const result = method === "upload" ? sendFile(path,body.file,body.type) : request(method,path,JSON.stringify(body));
  result.then(data=>process.stdout.write(JSON.stringify(data))).catch(e=>{ console.error(e.message); process.exitCode=1; });
}
let settings;
const config = () => settings ||= call("GET","/api/config");
module.exports = { appUrl, call, config, get:path=>call("GET",path), post:(path,body)=>call("POST",path,body),
  upload:(path,file,type)=>call("upload",path,{file,type}),
  brandSite:()=>appUrl({optional:true}) ? config().sources.brand.site : null };
