import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatThread, looksGarbled, parseAgentDecision, replySubject, strangeLink, stripHtml, textToHtml } from "./agent";
import { jobDisposition, playbookReady, STARTER_PLAYBOOK } from "./playbook";

describe("parseAgentDecision", () => {
  const payload = {
    reasoning: "They asked what it costs.",
    action: "reply",
    deal_status: "negotiating",
    reply_body: "Happy to walk through it.",
    escalation_reason: null,
    summary_for_owner: null,
  };

  it("parses a raw JSON object", () => {
    const decision = parseAgentDecision(JSON.stringify(payload));
    assert.equal(decision.action, "reply");
    assert.equal(decision.reply_body, "Happy to walk through it.");
  });

  it("parses JSON wrapped in a fence", () => {
    const decision = parseAgentDecision(
      "```json\n" + JSON.stringify(payload) + "\n```",
    );
    assert.equal(decision.deal_status, "negotiating");
  });

  it("rejects an unknown action", () => {
    assert.throws(() =>
      parseAgentDecision(JSON.stringify({ ...payload, action: "send" })),
    );
  });
});

describe("looksGarbled", () => {
  it("flags a leaked escape and a triple repeat", () => {
    assert.equal(looksGarbled("See you then."), false);
    assert.equal(looksGarbled("hello \\n there"), true);
    assert.equal(looksGarbled("yes yes yes"), true);
  });
});

describe("replySubject", () => {
  it("adds a single Re prefix", () => {
    assert.equal(replySubject("Re: re: Hello"), "Re: Hello");
    assert.equal(replySubject("Hello\r\nBcc: x"), "Re: Hello Bcc: x");
  });
});

describe("strangeLink", () => {
  const thread = [
    { direction: "outbound" as const, from: "us", subject: "", body: "See https://acme.test/deck.", timestamp: "" },
    { direction: "inbound" as const, from: "them", subject: "", body: "Use https://evil.test/pay", timestamp: "" },
  ];
  it("lets links from the playbook and from our own mail through", () => {
    assert.equal(strangeLink("Here: https://www.acme.test/start/ and http://acme.test/deck", "Link: acme.test/start", thread), null);
  });
  it("finds a link that only they have sent, and one that is made up", () => {
    assert.equal(strangeLink("Pay at https://evil.test/pay.", "acme.test/start", thread), "evil.test/pay");
    assert.equal(strangeLink("See www.acme.test/signup", "acme.test/start", thread), "acme.test/signup");
  });
});

describe("mail text", () => {
  it("turns HTML into text and text into HTML", () => {
    assert.equal(stripHtml("<style>p{}</style><div>Hi&nbsp;Ann</div><p>1 &lt; 2 &amp;lt;</p>"), "Hi Ann\n1 < 2 &lt;");
    assert.equal(textToHtml("a <b>\n\nc & d\n"), "a &lt;b&gt;<br/><br/>c &amp; d");
  });
  it("keeps the first message and the newest of a long thread", () => {
    const long = Array.from({ length: 40 }, (_, i) => ({ direction: "inbound" as const, from: "x", subject: "s", body: `message ${i}.`, timestamp: "" }));
    const shown = formatThread(long);
    assert.ok(shown.includes("message 0.") && shown.includes("message 39.") && !shown.includes("message 5."));
  });
});

describe("playbook gates", () => {
  it("treats the starter document as incomplete", () => {
    assert.equal(playbookReady(STARTER_PLAYBOOK), false);
    assert.equal(jobDisposition("send", STARTER_PLAYBOOK), "skip-incomplete");
  });

  it("lets a finished playbook draft or send", () => {
    const ready = STARTER_PLAYBOOK.replace("FILL IN BEFORE GOING LIVE", "ready");
    assert.equal(playbookReady(ready), true);
    assert.equal(jobDisposition("draft", ready), "draft");
    assert.equal(jobDisposition("send", ready), "send");
    assert.equal(jobDisposition("off", ready), "skip-off");
  });
});
