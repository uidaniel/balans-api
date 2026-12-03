/** From the bot review of 3 December 2026. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { asCommand } from "../parser/commands.ts";
import { step } from "./machine.ts";

/** As the handler does it: the command parser runs first, then the machine. */
const at = (state: string, text: string) => {
  const c = asCommand(text);
  const parsed = c ? ({ intent: c.intent, source: "command" } as never) : undefined;
  return step(state as never, {}, { text, today: { y: 2026, m: 12, d: 3 }, ...(parsed ? { parsed } : {}) }, "1.0");
};

describe("asked what Balans is, during setup", () => {
  for (const [state, text] of [["onboarding:form", "What is this for"], ["onboarding:business_name", "What is balans all about"], ["onboarding:business_name", "who are you"]] as const) {
    it(`"${text}" at ${state} is answered, and setup stays where it was`, () => {
      const r = at(state, text);
      assert.equal(r.next, state);
      assert.match(r.replies.join(" "), /Three steps, all in this chat/);
      assert.doesNotMatch(r.replies.join(" "), /Balans is our name/);
    });
  }

  it("a real business name still goes through", () => {
    assert.equal(at("onboarding:business_name", "Kemi Studio").next, "onboarding:bank");
  });
});

describe("a payment said without a number", () => {
  it("is a payment to record", () => {
    for (const t of ["Paid", "He has paid", "They paid", "its paid", "it's paid", "Payment received", "money has landed"]) {
      assert.equal(asCommand(t)?.intent, "record_payment", t);
    }
  });

  it(`is not "not paid"`, () => {
    assert.notEqual(asCommand("not paid")?.intent, "record_payment");
    assert.notEqual(asCommand("not paid yet")?.intent, "record_payment");
  });
});
