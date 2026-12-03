/**
 * What a client abroad is shown, on the page and on the sheet.
 *
 * Section 9 and acceptance criterion 10: the agreed price, the naira charge,
 * the bank disclaimer, and never anything about the freelancer's side of it.
 *
 * The bug these exist because of was found by rendering a PDF and looking at
 * it. Three of the eight layouts call the shared `due()` helper and five build
 * their own header, so teaching `due()` about currency left a $500 invoice
 * headed "TOTAL DUE (NGN) ₦663,500" with the agreed price nowhere on the
 * page — a perfectly well-formed document quoting a figure the client never
 * agreed to. Nothing about it looked wrong except the number.
 *
 * So the rule is not "the headline renders the currency"; it is that no
 * layout formats the headline itself. `headlineAmount` returns the string to
 * print, and these tests hold every layout to using it.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import type { Civil } from "../../core/dates.ts";
import { renderDocument } from "./page.ts";
import type { PublicDocument } from "./public.ts";
import { renderTemplate } from "../pdf/templates.ts";
import { headlineAmount } from "../pdf/kit.ts";
import type { DocumentData } from "../pdf/template.ts";

const TODAY: Civil = { y: 2026, m: 9, d: 24 };

/** $500 at 1,327, which is the PRD's worked example. */
const sheet = (over: Partial<DocumentData> = {}): DocumentData => ({
  variant: "invoice",
  number: 2,
  ref: "BL-0004",
  businessName: "pysav",
  businessEmail: "hello@pysav.ng",
  businessAddress: null,
  businessTin: null,
  logoDataUri: null,
  clientName: "Acme Ltd",
  clientEmail: "ap@acme.co.uk",
  lines: [
    { description: "Brand identity", qty: 1, unitAmountKobo: 663_500_00, amountKobo: 663_500_00 },
  ],
  subtotalKobo: 663_500_00,
  vatKobo: 0,
  vatPercent: null,
  totalKobo: 663_500_00,
  amountPaidKobo: 0,
  foreign: { currency: "USD", amountMinor: 500_00 },
  issueDate: TODAY,
  dueDate: { y: 2026, m: 10, d: 2 },
  notes: null,
  publicUrl: `https://payment.balans.ng/i/${"a".repeat(32)}`,
  legalLines: ["Issued by pysav via Balans", "Payments processed by Paystack"],
  showMadeWith: false,
  ...over,
});

const page = (over: Partial<PublicDocument> = {}): PublicDocument => ({
  id: "11111111-1111-1111-1111-111111111111",
  userId: "22222222-2222-2222-2222-222222222222",
  type: "invoice",
  number: 2,
  status: "sent",
  businessName: "pysav",
  clientName: "Acme Ltd",
  lines: [
    {
      description: "Brand identity",
      qty: 1,
      unitAmountKobo: 663_500_00,
      amountKobo: 663_500_00,
      originalAmountMinor: 500_00,
    },
  ],
  subtotalKobo: 663_500_00,
  vatKobo: 0,
  totalKobo: 663_500_00,
  amountPaidKobo: 0,
  passFeesToClient: false,
  dueDate: { y: 2026, m: 10, d: 2 },
  issueDate: TODAY,
  notes: null,
  subAccountCode: "ACCT_yxs6g56bmt5ykjq",
  plan: "pro",
  parts: [],
  foreign: { currency: "USD", amountMinor: 500_00, rate: 1327 },
  ...over,
});

describe("the price on the page", () => {
  const html = () => renderDocument(page(), TODAY, { token: "a".repeat(32) });

  it("leads with what the two of them agreed", () => {
    assert.match(html(), /<h1>\$500\.00<\/h1>/);
  });

  it("says what will actually leave the client's account, and who converts it, before the card", () => {
    /*
     * Section 9, and the reason is not politeness. The naira figure is what
     * appears on their statement; meeting it there for the first time is how
     * somebody decides they were overcharged by whoever sent the invoice.
     * Since 26 September 2026 it is said in the step between "Continue to
     * payment" and the card, with the rate, rather than under the headline.
     */
    const out = html();
    const step = out.slice(out.indexOf('id="confirm"'));
    assert.match(step, /Your card is charged in naira\. Your bank converts it, or the payment page can charge it in dollars at its own rate/);
    // Both conversions can move the statement a little off the agreed price;
    // saying so in that price's own currency is what stops the "overcharged" call.
    assert.match(step, /may show a little more than \$500\.00, usually by a few percent/);
    assert.match(step, /You pay<\/span><b>₦663,500<\/b>/);
    assert.match(step, /Rate<\/span><b>\$1 = ₦1,327\.00<\/b>/);
    assert.ok(out.indexOf('href="#confirm"') < out.indexOf('id="confirm"'), "the step opens from the button");
  });

  it("itemises in the currency each line was quoted in", () => {
    // A client who agreed to $500 for the brand identity should not have to
    // work out whether ₦663,500 is the same thing.
    assert.match(html(), /Brand identity<\/td><td class="r">\$500\.00<\/td>/);
  });

  it("totals in what was agreed while nothing is paid", () => {
    assert.match(html(), /Total<\/span><span>\$500\.00<\/span>/);
  });

  it("charges in naira on the card button, and only there", () => {
    // The page reads in dollars, so its button says where it goes. The button
    // that charges says the naira it charges, because that is what it does.
    const out = html();
    assert.match(out, /<a class="pay-btn" href="#confirm">Continue to payment<\/a>/);
    assert.match(out, /<button class="pay-btn" type="submit">Pay ₦663,500 by card<\/button>/);
  });

  it("keeps what is still owed in naira", () => {
    /*
     * It was part-paid in naira and it is charged in naira, and there is no
     * dollar figure for the remainder that anybody agreed to. Converting it
     * back would print a price that moves with the rate.
     */
    const part = renderDocument(page({ amountPaidKobo: 300_000_00, status: "part_paid" }), TODAY, {
      token: "a".repeat(32),
    });
    assert.match(part, /Still owed<\/span><span>₦363,500<\/span>/);
    assert.ok(!part.includes("$274"), "the balance was converted back into dollars");
  });

  it("says nothing about the freelancer's side of it", () => {
    // The client agreed to a price, not to somebody else's margins.
    const out = html().toLowerCase();
    for (const leak of ["you receive", "balans fee", "paystack fee", "after fees", "payout"]) {
      assert.ok(!out.includes(leak), `the page tells the client about "${leak}"`);
    }
  });

  it("names the processor that is actually going to take the card", () => {
    /*
     * The badge is the one place this page tells a stranger where the card
     * details they are about to type are going, and it once named the wrong
     * company on a dollar invoice whose only button opens Paystack's
     * checkout. A claim the very next screen contradicts is worse than no
     * claim: it is checkable, and it does not check out.
     */
    const out = html();
    assert.match(out, /Payments processed by[\s\S]*?Paystack/);
  });

  it("leaves a naira invoice exactly as it was", () => {
    const naira = renderDocument(
      page({
        foreign: null,
        lines: [
          { description: "Duplex render", qty: 1, unitAmountKobo: 350_000_00, amountKobo: 350_000_00 },
        ],
        subtotalKobo: 350_000_00,
        totalKobo: 350_000_00,
      }),
      TODAY,
      { token: "a".repeat(32) },
    );
    assert.match(naira, /<h1>₦350,000<\/h1>/);
    assert.ok(!naira.includes("Charged in Naira"), "a naira invoice explained its own currency");
    assert.match(naira, /Payment details: contact pysav/);
    assert.ok(!naira.includes("by card"), "naira is paid by transfer");
    // No processor badge at all: a transfer to the sender has none.
    assert.ok(!naira.includes("Payments processed by"), "a processor named on a transfer");
    assert.ok(!naira.includes("Paystack"), "a naira transfer credited to the card processor");
  });
});

describe("the price on the sheet", () => {
  /*
   * Every layout, not a sample of them. This is the check that would have
   * caught the Classic header: three of the eight go through `due()` and five
   * write their own, and the five were wrong while the three were right.
   */
  const IDS = [null, "classic", "ledger", "statement", "studio", "column", "mono", "band"];

  for (const id of IDS) {
    it(`prints the agreed price on ${id ?? "the default layout"}`, () => {
      // A layout id nobody recognises falls back to the default, and a
      // fallback still has to be right — so null here is a failure, not a
      // skip.
      const html = renderTemplate(id, sheet());
      assert.ok(html, `${id ?? "default"} rendered nothing`);
      assert.ok(html.includes("$500.00"), `${id ?? "default"} does not show the agreed price`);
      assert.ok(
        !/TOTAL DUE \(NGN\)/i.test(html),
        `${id ?? "default"} labels a dollar invoice as naira`,
      );
    });

    it(`explains the conversion on ${id ?? "the default layout"}`, () => {
      const html = renderTemplate(id, sheet());
      assert.ok(html);
      assert.match(html, /Charged in Naira as/);
    });
  }

  it("keeps the table and the totals in naira", () => {
    /*
     * What is charged. A sheet whose lines are in dollars and whose total is
     * in naira is a sheet an accountant cannot check, and this one may be
     * filed by somebody who was not in the conversation.
     */
    const html = renderTemplate(null, sheet());
    assert.ok(html);
    assert.match(html, /Subtotal<\/span><span class="tnum">₦663,500<\/span>/);
    assert.match(html, /Total<\/span><span class="tnum">₦663,500<\/span>/);
    // And the agreed price appears once, as the headline, rather than leaking
    // into the arithmetic below it.
    assert.equal((html.match(/\$500\.00/g) ?? []).length, 1);
  });

  it("does not offer a foreign price for a figure nobody quoted", () => {
    /*
     * Part-paid. What is left is a naira quantity — charged in naira,
     * credited in naira — and there is no dollar amount for it that anybody
     * agreed to. The headline falls back rather than inventing one.
     */
    const part = headlineAmount(sheet({ amountPaidKobo: 300_000_00 }));
    assert.equal(part.currency, "NGN");
    assert.equal(part.display, "₦363,500");

    const whole = headlineAmount(sheet());
    assert.equal(whole.currency, "USD");
    assert.equal(whole.display, "$500.00");
  });

  it("is never formatted by a layout itself", () => {
    /*
     * The rule the bug broke. A layout that formats `h.amount` is a layout
     * that will print naira on a dollar invoice the day somebody adds a
     * ninth one, and it will look completely normal.
     */
    for (const file of ["../pdf/templates.ts", "../pdf/template.ts"]) {
      const src = readFileSync(new URL(file, import.meta.url), "utf8");
      assert.ok(
        !src.includes("money(h.amount)"),
        `${file} formats the headline itself instead of using h.display`,
      );
    }
  });
});

describe("where a card payer's receipt goes", () => {
  /*
   * Paystack's checkout takes the email it is given when the payment starts
   * and has no box for one. A client whose sender left the email out was
   * paying with nowhere for the receipt to go — so the card step asks.
   */
  const draw = (clientHasEmail: boolean) =>
    renderDocument(page({ clientHasEmail }), TODAY, { token: "a".repeat(32), cardReady: true });

  it("asks for an email on the card step when there is none on file", () => {
    const out = draw(false);
    assert.match(out, /name="email" type="email"/);
    assert.match(out, /Email for your receipt/);
  });

  it("does not make somebody already known type it again", () => {
    assert.doesNotMatch(draw(true), /name="email"/);
  });

  it("never puts the client's address on a page anybody with the link can open", () => {
    // Only whether there is one. The page is public, so no address is ever
    // pre-filled into the box or printed anywhere on it.
    assert.doesNotMatch(draw(false), /value="[^"]*@/);
    assert.doesNotMatch(draw(true), /value="[^"]*@/);
  });

  it("keeps a typed address only where the sender gave none, and hands it to Paystack", () => {
    const routes = readFileSync(new URL("../http/routes/public.ts", import.meta.url), "utf8");
    assert.match(routes, /AND \(email IS NULL OR email = ''\)/, "a typed address could replace the sender's");
    assert.match(routes, /email: payerEmail \?\? `\$\{reference\}@receipts\.balans\.ng`/);
    assert.match(routes, /return again\("email"\)/, "a card payment goes ahead with nowhere for the receipt");
  });
});

/*
 * A deposit invoice priced abroad (3 December 2026): KSh 75,000, half now.
 * The rows under the headline said ₦392,247 each, to a client in Kenya, and
 * the "How to pay" line said KSh 37,500.01.
 */
describe("the parts of a split invoice priced abroad", () => {
  const part = (i: number, amountKobo: number, status: "payable" | "pending") => ({
    id: `p${i}`,
    position: i,
    label: i === 0 ? "50% deposit" : "Balance",
    amountKobo,
    status,
    paidAt: null,
    dueOn: i === 0 ? null : { y: 2026, m: 12, d: 26 },
  });
  const kenya = (over: Partial<PublicDocument> = {}) =>
    page({
      lines: [{ description: "Furnished apartment", qty: 1, unitAmountKobo: 784_494_00, amountKobo: 784_494_00, originalAmountMinor: 75_000_00 }],
      subtotalKobo: 784_494_00,
      totalKobo: 784_494_00,
      foreign: { currency: "KES", amountMinor: 75_000_00, rate: 784_494_00 / 75_000_00 },
      parts: [part(0, 392_247_00, "payable"), part(1, 392_247_00, "pending")],
      paymentDetails: "0111218204\nMpesa",
      ...over,
    } as Partial<PublicDocument>);

  it("shows each part in the agreed currency, never naira", () => {
    const html = renderDocument(kenya(), TODAY, { token: "a".repeat(32) });
    const parts = html.slice(html.indexOf('class="parts"'), html.indexOf("How to pay"));
    assert.doesNotMatch(parts, /₦392,247/);
    assert.equal(parts.match(/KSh\s?37,500\.00/g)?.length, 2);
  });

  it("asks for exactly half, not a cent over", () => {
    const html = renderDocument(kenya(), TODAY, { token: "a".repeat(32) });
    assert.match(html, /KSh\s?37,500\.00 to/);
    assert.doesNotMatch(html, /37,500\.01/);
  });

  it("parts that do not divide evenly still add up to the total", () => {
    const html = renderDocument(
      page({
        parts: [part(0, 221_166_67, "payable"), part(1, 221_166_67, "pending"), part(2, 221_166_66, "pending")],
      } as Partial<PublicDocument>),
      TODAY,
      { token: "a".repeat(32) },
    );
    const parts = html.slice(html.indexOf('class="parts"'), html.indexOf('class="parts"') + 3000);
    assert.equal(parts.match(/\$166\.67/g)?.length, 2);
    assert.equal(parts.match(/\$166\.66/g)?.length, 1);
  });
});

/*
 * "Deposit due Friday" showed Friday on the draft and "Due now", with no
 * date, on the client's page (3 December 2026).
 */
describe("a deposit with a date of its own, on the page", () => {
  const part = (i: number, status: "payable" | "pending", dueOn: Civil | null) => ({
    id: `p${i}`, position: i, label: i === 0 ? "50% deposit" : "Balance",
    amountKobo: 331_750_00, status, paidAt: null, dueOn,
  });
  const rows = (dueOn: Civil | null) => {
    const html = renderDocument(
      page({ foreign: null, parts: [part(0, "payable", dueOn), part(1, "pending", { y: 2026, m: 10, d: 2 })] } as Partial<PublicDocument>),
      TODAY,
      { token: "a".repeat(32) },
    );
    return html.slice(html.indexOf('class="parts"'), html.indexOf('class="parts"') + 1500);
  };

  it("says Next and the date while the day is still ahead", () => {
    const r = rows({ y: 2026, m: 9, d: 26 });
    assert.doesNotMatch(r, /Due now/);
    assert.match(r, /class="tag">Next</);
    assert.match(r, /class="on">[^<]*26 Sep/);
  });

  it("says Due now on the day, and after", () => {
    assert.match(rows(TODAY), /Due now/);
    assert.match(rows({ y: 2026, m: 9, d: 20 }), /Due now/);
    assert.match(rows(null), /Due now/);
  });
});
