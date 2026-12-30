"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const { Budget } = require("@app/client");
const { pool, transaction } = require("./database");
const context = new AsyncLocalStorage();
let active = 0;

function budget() {
  const b = context.getStore();
  if (!b) throw new Error("Paid step outside a run");
  return b;
}

async function withRun(kind,limit,work) {
  if (context.getStore()) {
    const parent = budget();
    const amount = Math.min(limit,parent.limit-parent.held-parent.usd);
    if (!(amount > 0)) throw new Error("Run spending limit reached");
    const child = new Budget(amount);
    parent.held += amount;
    try { return await context.run(child,work,child); }
    finally { parent.held -= amount; parent.usd += child.usd; }
  }
  await recover();
  const daily = Number(process.env.DAILY_LIMIT_USD || "5");
  const { id, allowance } = await transaction(async db => {
    await db.query("SELECT pg_advisory_xact_lock(88014)");
    const [r] = (await db.query(`SELECT coalesce(sum(CASE WHEN status='running' THEN reserved ELSE usd END),0)
      AS total FROM paid_runs WHERE created_at>now()-interval '24 hours'`)).rows;
    const allowance = Math.min(limit,daily - Number(r.total));
    if (!(allowance > 0)) throw new Error("Daily spending limit reached");
    const [row] = (await db.query("INSERT INTO paid_runs(kind,reserved) VALUES($1,$2) RETURNING id",[kind,allowance])).rows;
    return { id:row.id,allowance };
  });
  active++;
  const b = new Budget(allowance);
  const save = status => pool.query("UPDATE paid_runs SET usd=$2,status=$3,updated_at=now() WHERE id=$1",[id,b.usd,status]);
  const beat = setInterval(() => save("running").catch(() => {}),30000);
  let status = "failed";
  try {
    const value = await context.run(b,work,b);
    if (value?.status !== "failed" && value?.error !== true) status = "done";
    return value;
  } finally {
    clearInterval(beat);
    active--;
    await save(status);
  }
}
// These model lists have published rates in the shared client.
const ai = require("./platforms").ai;
const priced = new Set(["anthropic/claude-haiku-5.5","anthropic/claude-sonnet-5.6","anthropic/claude-opus-5.6",
  "openai/gpt-6-luna","openai/gpt-6.2-sol","google/gemini-3.8-flash","google/gemini-3.5-flash"]);

function promptTokens(body) {
  let images = 0;
  const text = JSON.stringify(body,(_,v) => {
    if (typeof v === "string" && v.startsWith("data:")) { images++; return; }
    return v;
  });
  return text.length/3 + 3000*images;
}

async function chat(body) {
  const models = [body.model].flat();
  if (!models.length || models.some(model => !priced.has(model))) throw new Error("Unknown model price");
  const b = budget();
  const start = b.usd;
  for (const model of models) {
    const request = {...body,model};
    if (model.startsWith("openai/") && request.max_tokens) {
      request.max_completion_tokens=request.max_tokens;
      delete request.max_tokens;
    }
    const tokens = promptTokens(request);
    // The client may send three times and charge for each lost answer.
    const reserve = 3 * ai.priceOf(model,{
      prompt_tokens:tokens,
      completion_tokens:body.max_tokens ?? body.max_completion_tokens ?? 4000,
    });
    if (!b.fits(reserve)) throw new Error("Run spending limit reached");
    try {
      const answer = await withRun("model",reserve,async child => {
        const a = await ai.llm(request,{budget:child});
        if ((!a.usage || !Object.keys(a.usage).length) && !a.estimated) {
          child.usd += ai.priceOf(model,{
            prompt_tokens:tokens,
            completion_tokens:Math.ceil(JSON.stringify(a.choices || []).length/3),
          });
          a.estimated = true;
        }
        return a;
      });
      answer.usd = b.usd - start;
      return answer;
    } catch (e) {
      if (e.fatal || model===models.at(-1)) throw e;
    }
  }
}

async function recover(agent=false) {
  // Retain the reservation if a worker died between billing and saving.
  await pool.query(`UPDATE paid_runs SET status='failed',usd=greatest(usd,reserved),updated_at=now()
    WHERE status='running' AND (($1 AND kind='agent') OR updated_at<now()-interval '1 hour')`,[agent]);
}
module.exports = { withRun,budget,chat,recover,busy:()=>active>0 };
