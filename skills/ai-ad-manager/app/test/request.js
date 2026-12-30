"use strict";
const assert=require("node:assert/strict");
const http=require("node:http");
const {Duplex}=require("node:stream");
const {app}=require("../src/server");
// Exercise Express without binding a port.
function request(method,url,body,headers={},status=200) {
  return new Promise((resolve,reject)=>{
    const chunks=[];
    const socket=new Duplex({highWaterMark:1024*1024,read(){},write(chunk,enc,done){chunks.push(chunk);done();}});
    const req=new http.IncomingMessage(socket);
    req.method=method; req.url=url;
    const bytes=Buffer.isBuffer(body)?body:Buffer.from(JSON.stringify(body??{}));
    req.headers={host:"local","x-forwarded-email":"User@example.org",...headers};
    if(method!=="GET"){
      req.headers["content-type"] ||= "application/json";
      req.headers["content-length"]=String(bytes.length);
      req.push(bytes);
    }
    req.complete=true;req.push(null);
    const res=new http.ServerResponse(req);
    res.assignSocket(socket);
    res.on("finish",()=>{
      try {
        const raw=Buffer.concat(chunks).toString().split("\r\n\r\n").slice(1).join("\r\n\r\n");
        assert.equal(res.statusCode,status,url+" "+raw.slice(0,500));
        resolve(String(res.getHeader("content-type")).includes("application/json") ? JSON.parse(raw) : raw);
      } catch(e){reject(e);}
    });
    app.handle(req,res);
  });
}
module.exports=request;
