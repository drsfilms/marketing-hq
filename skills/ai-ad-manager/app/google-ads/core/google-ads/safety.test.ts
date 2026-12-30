import assert from "node:assert/strict";
import { it } from "node:test";
import { fitCopy, rsaHeadlineAssets, wasteQualifies } from "./writes";
import { parseClassifierContent } from "./classify";

it("a spike needs real spend and a nonzero baseline",()=>{
  const spike={spend:1,conversions:0,recent:1,baseline:0.01};
  assert.equal(wasteQualifies(spike,100),false);
  assert.equal(wasteQualifies(spike,2),false);
  assert.equal(wasteQualifies({...spike,spend:55,recent:55},100),true);
  assert.equal(wasteQualifies({...spike,spend:55,recent:55,baseline:0},100),false);
  assert.equal(wasteQualifies({...spike,spend:200,conversions:1},100),false);
  assert.equal(wasteQualifies({...spike,spend:100},100),true);
});

it("keeps whole words in headlines and descriptions",()=>{
  const prefix="a".repeat(26);
  assert.deepEqual(rsaHeadlineAssets([prefix+" today","x".repeat(32)]),[{text:prefix,pinnedField:"HEADLINE_1"}]);
  assert.equal(fitCopy("a".repeat(88)+" today",90),"a".repeat(88));
  assert.equal(fitCopy("a".repeat(90)+" today",90),"a".repeat(90));
  assert.equal(fitCopy("a".repeat(91),90),"");
});

it("accepts fenced intent JSON",()=>{
  const verdicts=[{term:"text",offIntent:true,confidence:0.8,reason:"test"}];
  assert.deepEqual(parseClassifierContent("```json\n"+JSON.stringify({verdicts})+"\n```"),verdicts);
  assert.equal(parseClassifierContent("```json\nIncomplete\n```"),null);
});
