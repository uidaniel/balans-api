/**
 * The public page.
 *
 * Two things are being checked. That the page tells the truth about money and
 * status, and that nothing a user types can escape into the markup — this is
 * the only page in the system rendered from user input and shown to a third
 * party, so it is the only place where that mistake reaches a stranger.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Civil } from "../../core/dates.ts";
import { esc, renderDocument, renderNotFound } from "./page.ts";
import { outstandingKobo, payable, type PublicDocument } from "./public.ts";
import { askFor, draftSummary, sentMessage } from "./summary.ts";
import {
  debtorsMessage,
  limitReachedMessage,
  notFoundMessage,
  statusMessage,
  summaryMessage,
} from "./reports.ts";

const TODAY: Civil = { y: 2026, m: 9, d: 23 };

const doc = (over: Partial<PublicDocument> = {}): PublicDocument => ({
  id: "11111111-1111-1111-1111-111111111111",
  userId: "22222222-2222-2222-2222-222222222222",
  type: "invoice",
  number: 7,
  status: "sent",
  businessName: "Kemi Adeyemi Studio",
  clientName: "Zenith Homes",
  lines: [{ description: "duplex 3D render", qty: 1, unitAmountKobo: 350_000_00, amountKobo: 350_000_00 }],
  subtotalKobo: 350_000_00,
  vatKobo: 0,
  totalKobo: 350_000_00,
  amountPaidKobo: 0,
  passFeesToClient: false,
  dueDate: { y: 2026, m: 9, d: 25 },
  issueDate: TODAY,
  notes: null,
  subAccountCode: "MFY_SUB_123",
  plan: "free",
  // No parts by default: an ordinary invoice is one payment.
  parts: [],
  // Priced in naira, like nearly every invoice this product sends.
  foreign: null,
  ...over,
});

const render = (d: PublicDocument) => renderDocument(d, TODAY, { token: "a".repeat(32) });

describe("what the page says", () => {
  it("shows the amount, who it is from, and who it is for", () => {
    const html = render(doc());
    assert.match(html, /₦350,000/);
    assert.match(html, /Kemi Adeyemi Studio/);
    assert.match(html, /Zenith Homes/);
    assert.match(html, /duplex 3D render/);
    assert.match(html, /Invoice 0007/);
  });

  it("sends the client to the sender when a naira invoice has no account on it", () => {
    // Balans takes no naira of its own: the client pays the sender directly.
    const html = render(doc());
    assert.doesNotMatch(html, /<button/);
    assert.match(html, /Payment details: contact /);
  });

  it("shows VAT only when there is some", () => {
    assert.doesNotMatch(render(doc()), /VAT/);
    const withVat = render(doc({ vatKobo: 26_250_00, totalKobo: 376_250_00 }));
    assert.match(withVat, /VAT/);
    assert.match(withVat, /₦26,250/);
  });

  it("shows what is still owed after a part payment", () => {
    const html = render(doc({ amountPaidKobo: 100_000_00, status: "part_paid" }));
    assert.match(html, /Still owed/);
    assert.match(html, /₦250,000/);
  });

  it("says when an invoice is late", () => {
    const html = render(doc({ dueDate: { y: 2026, m: 9, d: 1 } }));
    assert.match(html, /Was due/);
  });

  it("does not shout about a date that has not come", () => {
    assert.doesNotMatch(render(doc()), /Was due/);
    assert.match(render(doc()), /Due Fri, 25 Sep/);
  });
});

describe("what the page refuses to do", () => {
  it("will not take money for a paid invoice", () => {
    const html = render(doc({ status: "paid", amountPaidKobo: 350_000_00 }));
    assert.doesNotMatch(html, /<button/);
    assert.match(html, /Paid in full/);
  });

  it("will not take money for a cancelled one", () => {
    const html = render(doc({ status: "cancelled" }));
    assert.doesNotMatch(html, /<button/);
    assert.match(html, /cancelled/i);
  });

  it("will not take money for a quote", () => {
    const html = render(doc({ type: "quote" }));
    assert.doesNotMatch(html, /<button/);
    assert.match(html, /quote, not an invoice/i);
    assert.match(html, /Valid until/);
  });

  it("will not take money with nowhere to settle it", () => {
    // Without a subaccount the payment would land in our own wallet, which is
    // the one thing this product must never do.
    const html = render(doc({ subAccountCode: null }));
    assert.doesNotMatch(html, /<button/);
    assert.match(html, /Payment details: contact /i);
  });

  it("never states an amount the document does not hold", () => {
    const html = render(doc());
    // The only amounts on the page are the line, the total and the button.
    const amounts = [...html.matchAll(/₦[\d,]+(?:\.\d{2})?/g)].map((m) => m[0]);
    for (const a of amounts) assert.equal(a, "₦350,000", `stray amount ${a}`);
  });
});

describe("nothing a user types can escape", () => {
  const nasty = '<script>alert(1)</script>" onmouseover="alert(2)';

  it("escapes the business name", () => {
    const html = render(doc({ businessName: nasty }));
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
  });

  it("escapes the client name", () => {
    const html = render(doc({ clientName: nasty }));
    assert.doesNotMatch(html, /<script>/);
  });

  it("escapes a line description", () => {
    const html = render(doc({ lines: [{ description: nasty, qty: 1, unitAmountKobo: 100, amountKobo: 100 }] }));
    assert.doesNotMatch(html, /<script>/);
  });

  it("escapes notes, which are free text and the longest field", () => {
    const html = render(doc({ notes: nasty }));
    assert.doesNotMatch(html, /<script>/);
  });

  it("escapes quotes, so nothing breaks out of an attribute", () => {
    assert.equal(esc('" onmouseover="x'), "&quot; onmouseover=&quot;x");
    assert.equal(esc("it's"), "it&#39;s");
    assert.equal(esc("a & b"), "a &amp; b");
    // Ampersands first, or the escapes themselves get double-escaped.
    assert.equal(esc("<&>"), "&lt;&amp;&gt;");
  });

  it("adds no tag to the markup, whatever the fields contain", () => {
    // Counting rather than searching: the page has its own <b> around the
    // business name, so the question is not whether a tag is present but
    // whether the input put one there.
    const tags = (html: string) => (html.match(/<[a-z][a-z0-9]*[\s>]/gi) ?? []).length;

    const benign = render(
      doc({
        businessName: "Studio",
        clientName: "Zenith",
        notes: "thanks",
        lines: [{ description: "render", qty: 1, unitAmountKobo: 100, amountKobo: 100 }],
      }),
    );
    const hostile = render(
      doc({
        businessName: "<b>bold</b>",
        clientName: "<i>italic</i>",
        notes: "<u>under</u><script>alert(1)</script>",
        lines: [{ description: "<em>em</em><img src=x onerror=alert(1)>", qty: 1, unitAmountKobo: 100, amountKobo: 100 }],
      }),
    );

    assert.equal(tags(hostile), tags(benign), "hostile input added tags to the page");
    // No opening tag survived. The words themselves may remain — "onerror" as
    // escaped text is just a word — and what matters is that nothing can open
    // an element to hang it on.
    //
    // Checked against what the input tried to open, not against the tag names
    // in the abstract: the page has an <img> of its own for the processor's
    // mark, and the count above is what proves the input added none.
    assert.doesNotMatch(hostile, /<script/i, "a script tag was opened");
    assert.doesNotMatch(hostile, /<img[^>]*onerror/i, "an event handler was opened");
    assert.doesNotMatch(hostile, /<img\s+src=x/i, "the input's img rendered");
    assert.doesNotMatch(hostile, /<b>bold|<i>italic|<u>under|<em>em/i, "input markup rendered");
    // And it is still visible to the reader, just as text.
    assert.match(hostile, /&lt;script&gt;/);
    assert.match(hostile, /&lt;img src=x onerror/);
  });
});

describe("the page keeps the user's business to themselves", () => {
  it("never renders anything that is not on the document", () => {
    // The client sees what they are being billed. Not a phone number, not an
    // email, not a bank account, not a subaccount code.
    const html = render(doc());
    assert.ok(!html.includes("MFY_SUB_123"), "the subaccount code must not be in the page");
    assert.ok(!html.includes("22222222"), "the user id must not be in the page");
    assert.ok(!html.includes("11111111"), "the document id must not be in the page");
  });

  it("asks search engines to stay away", () => {
    assert.match(render(doc()), /noindex/);
    assert.match(renderNotFound(), /noindex/);
  });
});

describe("a token that leads nowhere", () => {
  it("gives away nothing about whether it was ever real", () => {
    const html = renderNotFound();
    assert.match(html, /Nothing here/);
    assert.doesNotMatch(html, /invoice|expired token|deleted/i);
  });
});

describe("payable, as a rule rather than a rendering", () => {
  it("agrees with what the page shows", () => {
    const cases: [Partial<PublicDocument>, boolean][] = [
      // Naira with no account on it: nothing to pay through.
      [{}, false],
      [{ status: "viewed" }, false],
      [{ status: "overdue" }, false],
      [{ status: "part_paid", amountPaidKobo: 100_000_00 }, false],
      [{ status: "paid", amountPaidKobo: 350_000_00 }, false],
      [{ status: "cancelled" }, false],
      [{ type: "quote" }, false],
      [{ type: "sample" }, false],
      [{ subAccountCode: null }, false],
      [{ amountPaidKobo: 350_000_00 }, false],
    ];
    for (const [over, expected] of cases) {
      const d = doc(over);
      assert.equal(payable(d).ok, expected, JSON.stringify(over));
      assert.equal(render(d).includes("<button"), expected, `page disagrees: ${JSON.stringify(over)}`);
    }
  });

  it("never reports a negative balance", () => {
    // An overpayment is a refund problem, not a "we owe you a Pay button".
    assert.equal(outstandingKobo(doc({ amountPaidKobo: 400_000_00 })), 0);
  });
});

describe("the messages that go with a document", () => {
  // The same one-emoji budget the conversation keeps. These were outside the
  // machine's VOICE object and so outside the test that enforces it.
  const EMOJI = /\p{Extended_Pictographic}/gu;
  const firstLine = (m: string) => m.split("\n")[0];

  const messages = () => {
    const d = doc();
    const draft = {
      ...d,
      clientEmail: null,
      lines: d.lines.map((l) => ({ ...l })),
      vatPercent: null,
      depositPercent: null,
      publicToken: null,
    } as never;
    const sent = sentMessage(draft, { number: 7, publicToken: "abc" }, "https://balans.ng", TODAY);
    return [
      draftSummary(draft, TODAY, "free"),
      // One message now: the note travels inside the caption rather than
      // following as a second bubble, so there are no longer two halves.
      sent.forward,
      askFor("client_name", {}),
      askFor("amount", { clientName: "Zenith" }),
      askFor("description", {}),
      askFor("due_date", {}),
    ];
  };

  it("uses at most one emoji, at the very start", () => {
    for (const m of messages()) {
      const found = m.match(EMOJI) ?? [];
      assert.ok(found.length <= 1, `${found.length} emoji in: ${firstLine(m)}`);
      if (found.length === 1) {
        assert.ok(m.startsWith(found[0]!), `emoji must lead: ${firstLine(m)}`);
      }
    }
  });

  it("uses WhatsApp bold, not Markdown", () => {
    for (const m of messages()) assert.ok(!m.includes("**"), `Markdown bold in: ${m}`);
  });
});

describe("the messages that report on the books", () => {
  const EMOJI = /\p{Extended_Pictographic}/gu;
  const firstLine = (m: string) => m.split("\n")[0];

  const debt = {
    number: 3, clientName: "Zenith Homes", outstandingKobo: 350_000_00,
    dueDate: { y: 2026, m: 7, d: 20 }, daysLate: 65, status: "overdue",
  };

  const messages = () => [
    debtorsMessage({ rows: [debt], totalKobo: 350_000_00, more: 2, moreKobo: 5_000_00 }, TODAY),
    debtorsMessage({ rows: [], totalKobo: 0, more: 0, moreKobo: 0 }, TODAY),
    statusMessage(
      { number: 3, type: "invoice", clientName: "Zenith Homes", status: "viewed",
        totalKobo: 350_000_00, paidKobo: 0, dueDate: { y: 2026, m: 9, d: 25 },
        sentAt: new Date(), viewedAt: new Date(), paidAt: null, publicToken: "abc" },
      TODAY, "https://balans.ng",
    ),
    summaryMessage({
      period: { from: TODAY, to: TODAY, label: "this month" },
      invoicedKobo: 100_000_00, documents: 2, paidKobo: 50_000_00,
      outstandingKobo: 50_000_00, overdueKobo: 0,
      topClients: [{ name: "Zenith", paidKobo: 50_000_00 }],
    }),
    limitReachedMessage(3),
    notFoundMessage({ clientName: "Zenith" }),
    notFoundMessage({ number: 3 }),
    notFoundMessage({}),
  ];

  it("renders every emoji as an emoji", () => {
    // A Python-style escape written into a TypeScript template literal ends up
    // in the message as the text "U0001f4b0". This is what says so.
    for (const m of messages()) {
      assert.doesNotMatch(m, /U[0-9a-f]{4,8}/i, `unrendered escape in: ${firstLine(m)}`);
      assert.doesNotMatch(m, /\\u[0-9a-f]{4}/i, `unrendered escape in: ${firstLine(m)}`);
    }
  });

  it("uses at most one emoji, at the very start", () => {
    for (const m of messages()) {
      const found = m.match(EMOJI) ?? [];
      assert.ok(found.length <= 1, `${found.length} emoji in: ${firstLine(m)}`);
      if (found.length === 1) {
        assert.ok(m.startsWith(found[0]!), `emoji must lead: ${firstLine(m)}`);
      }
    }
  });

  it("never calls the user's clients debtors", () => {
    // F14: "Client-facing surfaces never use the word debtor." Nor does this
    // one — the user is not a bank.
    for (const m of messages()) assert.doesNotMatch(m, /debtor/i, m);
  });

  it("uses WhatsApp bold, not Markdown", () => {
    for (const m of messages()) assert.ok(!m.includes("**"), `Markdown bold in: ${m}`);
  });
});

describe("a card that cannot be taken at all", () => {
  /*
   * The bug: "Card payment is not available on this invoice yet" rendered as
   * a banner directly above a live "Pay ₦28,527.28 by card" button. The
   * invoice really was payable, so `can.ok` held and the button came back
   * under its own error message — telling a stranger both that they cannot
   * pay and to press here to pay. The one who met it pressed six times in
   * fifteen seconds.
   *
   * Hiding the button on that error was the obvious fix and the wrong one.
   * The error travels in the query string so that the page survives a reload,
   * which meant a stale `?e=` left the page dead for ever — including after
   * the cause had been fixed. So the button follows the condition instead,
   * and the condition is known before anybody presses anything.
   */
  const foreign = () =>
    doc({ foreign: { currency: "USD", amountMinor: 20_00, rate: 1426 } });

  // `.pay-btn` is also a rule in the stylesheet, so the class name alone
  // proves nothing about what is on the page. The markup is the question.
  const BUTTON = /<button class="pay-btn"/;

  const render = (over: { cardReady?: boolean; error?: { text: string } }) =>
    renderDocument(foreign(), TODAY, { token: "a".repeat(32), ...over });

  it("says so once, instead of offering a button that cannot work", () => {
    const html = render({ cardReady: false });
    assert.match(html, /Card payment is not available/);
    assert.ok(!BUTTON.test(html), "the button that cannot work is offered anyway");
    assert.ok(!html.includes("</form>"), "and the form behind it");
  });

  it("does not need anybody to have pressed anything first", () => {
    // The whole point of moving this off the error: the payer never meets a
    // button that was always going to refuse them.
    assert.ok(!BUTTON.test(render({ cardReady: false })));
  });

  it("is not left dead by a stale error in the url", () => {
    /*
     * The regression this replaces. `?e=card_unavailable` stays in the
     * address bar across a reload, so a page that keyed off it stayed broken
     * after the sender fixed their bank. Once the card can be taken, the
     * button is there — whatever the last attempt said.
     */
    const html = render({
      cardReady: true,
      error: { text: "Card payment is not available on this invoice yet." },
    });
    assert.match(html, BUTTON, "a stale error is still hiding the button");
  });

  it("keeps the button for a failure that another tap could fix", () => {
    const html = render({
      cardReady: true,
      error: { text: "We could not reach the payment provider." },
    });
    assert.match(html, /could not reach the payment provider/);
    assert.match(html, BUTTON);
  });

  it("leaves a naira invoice alone, since no card is involved", () => {
    // `cardReady` is only ever consulted on a foreign invoice: a naira page
    // reads the same either way.
    assert.equal(
      renderDocument(doc(), TODAY, { token: "a".repeat(32), cardReady: false }),
      renderDocument(doc(), TODAY, { token: "a".repeat(32), cardReady: true }),
    );
  });
});

describe("the number a client reads", () => {
  it("is the sender's own number, padded to four digits", () => {
    // Since 3 October 2026. The platform reference counted every invoice on
    // Balans, which is not a number the sender or their client knows.
    const html = render(doc({ number: 2, ref: "BL-0019" }));
    assert.match(html, /Invoice 0002/);
    assert.doesNotMatch(html, /Invoice 0019/);
  });

  it("does not cut a number longer than four digits", () => {
    assert.match(render(doc({ number: 12345, ref: null })), /Invoice 12345/);
  });

  it("falls back to the reference when there is no number", () => {
    assert.match(render(doc({ number: null as unknown as number, ref: "BL-0019" })), /Invoice 0019/);
  });
});

describe("a card invoice with no stored subaccount code", () => {
  /*
   * Setup stopped making subaccounts on 26 September 2026, and every dollar
   * invoice after that said "Online payment is not set up". A card
   * payment settles through a Paystack subaccount made on the first payment,
   * so a bank account is all it needs.
   */
  const card = { currency: "USD", amountMinor: 600_00, rate: 1328.96 } as PublicDocument["foreign"];

  it("can be paid when the sender has a bank account", () => {
    assert.deepEqual(payable(doc({ foreign: card, subAccountCode: null, hasPayoutAccount: true })), { ok: true });
  });

  it("cannot when they have none", () => {
    assert.equal(payable(doc({ foreign: card, subAccountCode: null, hasPayoutAccount: false })).ok, false);
  });
});

describe("the order a phone reads the page in", () => {
  /*
   * How to pay comes straight after what is owed, before the list of items
   * (14 October 2026). The account sat under every line item, and a client
   * who came to pay had to scroll past the list to find it. On a wide screen
   * the grid puts the paying in its own column whatever the markup's order.
   */
  const bank = { bankName: "GTBank", accountName: "DANNY CODES LTD", accountNumber: "0123456789", last4: "6789" };
  const order = (html: string, first: string) => {
    const summary = html.indexOf('<section class="card summary">');
    const pay = html.indexOf(first);
    const items = html.indexOf('<section class="card items">');
    assert.ok(summary > -1 && pay > -1 && items > -1, `all three are on the page (${first})`);
    assert.ok(summary < pay && pay < items, `${first} sits between the summary and the items`);
  };

  it("puts the bank transfer details before what it is for", () => {
    const html = render(doc({ type: "payment_request", bank }));
    order(html, "Pay by bank transfer");
    order(html, "Copy account number");
    assert.ok(html.indexOf("Copy account number") < html.indexOf("What it is for"));
  });

  it("does the same for a card payment abroad", () => {
    const html = renderDocument(
      doc({
        foreign: { currency: "USD", amountMinor: 50_000, rate: 1_500 },
      }),
      TODAY,
      { token: "a".repeat(32), cardReady: true },
    );
    order(html, "Continue to payment");
  });

  it("and for a page with nothing left to pay", () => {
    order(render(doc({ status: "paid", amountPaidKobo: 350_000_00 })), "Paid in full. Nothing more to do.");
    order(render(doc({ status: "cancelled" })), "was cancelled and cannot be paid");
    order(render(doc({ type: "quote" })), "This is a quote, not an invoice.");
  });

  it("keeps the paying in its own column on a wide screen", () => {
    const html = render(doc({ bank }));
    assert.match(html, /\.side\{grid-column:2;grid-row:1 \/ span 2;/);
    assert.match(html, /\.items\{grid-column:1;grid-row:2\}/);
  });

  it("calls a payment request one beside the account", () => {
    const html = render(doc({ type: "payment_request", bank }));
    assert.match(html, /This payment request is paid straight/);
    assert.doesNotMatch(html, /This invoice is paid/);
    // No PDF and no receipt yet: no download row, and no empty one either.
    assert.doesNotMatch(html, /class="files"/);
  });
});

describe("a card payment in progress (31 October 2026)", () => {
  it("asks for it while the page is open, and only then", () => {
    const with_ = renderDocument(doc(), TODAY, { token: "a".repeat(32), pending: true });
    assert.match(with_, /\/status/);
    assert.match(with_, /location\.reload/);
    assert.doesNotMatch(renderDocument(doc(), TODAY, { token: "a".repeat(32) }), /\/status'/);
  });
});

describe("their own payment details (3 November 2026)", () => {
  it("say Balans has not checked them, and how to tell us", () => {
    const html = renderDocument(doc({ paymentDetails: "PayPal: ada@example.com" }), TODAY, { token: "a".repeat(32) });
    assert.match(html, /PayPal: ada@example\.com/);
    assert.match(html, /gave these details\. Balans has not checked them/);
    assert.match(html, /href="mailto:[^"?]+\?subject=Payment%20details/);
  });
});

describe("\"I've paid\" (5 November 2026)", () => {
  const bank = { bankName: "GTBank", accountNumber: "0123456789", accountName: "KEMI ADEYEMI", last4: "6789" };
  it("offers the button under the bank details, posting to the claim route", () => {
    const html = renderDocument(doc({ bank } as never), TODAY, { token: "a".repeat(32) });
    assert.match(html, new RegExp(`<form method="post" action="/i/${"a".repeat(32)}/paid"`));
    assert.match(html, /I&rsquo;ve paid/);
  });

  it("says it was passed on, once pressed, instead of offering it again", () => {
    const html = renderDocument(doc({ bank, paidClaimAt: new Date() } as never), TODAY, { token: "a".repeat(32) });
    assert.match(html, /We told Kemi Adeyemi Studio you&rsquo;ve paid/);
    assert.doesNotMatch(html, /\/paid" class="claim"/);
  });

  it("is under their own details too", () => {
    const html = renderDocument(doc({ paymentDetails: "Opay 8012345678" }), TODAY, { token: "a".repeat(32) });
    assert.match(html, /\/paid" class="claim"/);
  });
});

describe("I've paid asks first (5 November 2026)", () => {
  it("opens a confirmation with a way back before it tells the sender", () => {
    const html = renderDocument(doc({ paymentDetails: "Opay 8012345678" }), TODAY, { token: "a".repeat(32) });
    assert.match(html, /<dialog class="confirm" id="paid-confirm"/);
    assert.match(html, />Cancel</);
    assert.match(html, />Yes, I&rsquo;ve paid</);
    assert.match(html, /showModal/);
  });
});

describe("the download buttons (5 November 2026)", () => {
  it("ask for the file to be saved, not opened", () => {
    const html = renderDocument(doc({ amountPaidKobo: 100_000_00, status: "part_paid" }), TODAY, { token: "a".repeat(32) });
    assert.match(html, /\/pdf\?download" download>/);
    assert.match(html, /\/receipt\?download" download>/);
  });
});

describe("the invitation (5 November 2026)", () => {
  it("is on a Free sender's page, straight into the chat, tagged", () => {
    const html = renderDocument(doc(), TODAY, { token: "a".repeat(32) });
    assert.match(html, /class="invite"/);
    assert.match(html, /href="[^"]+\/start\?ref=invoice"/);
  });

  it("is never on a paying Pro sender's page", () => {
    const html = renderDocument(doc({ plan: "pro", senderPaid: true }), TODAY, { token: "a".repeat(32) });
    assert.doesNotMatch(html, /class="invite"/);
  });

  it("is on a free-trial document, drawn as Pro but not paid for", () => {
    const html = renderDocument(doc({ plan: "pro", senderPaid: false }), TODAY, { token: "a".repeat(32) });
    assert.match(html, /class="invite"/);
  });

  // A blue button with black words on it, on a blue brand's page (3 December 2026).
  it("stays Balans gold on a page in the sender's colour", () => {
    const html = renderDocument(doc({ plan: "pro", senderPaid: false, brandColor: "#1E5BD8" }), TODAY, { token: "a".repeat(32) });
    const css = [...html.matchAll(/a\.invite-btn\{[^}]*\}/g)].map((m) => m[0]);
    assert.match(css.at(-1)!, /background:#F5B82E;color:#08130F/);
  });
});

// White on a white card, on every Pro page with a colour (3 December 2026).
describe("I've paid, on a page in the sender's colour", () => {
  it("is not forced to the colour meant for words on their colour", () => {
    const html = renderDocument(
      doc({ plan: "pro", brandColor: "#1E5BD8", paymentDetails: "0111218204\nMpesa" } as never),
      TODAY,
      { token: "a".repeat(32) },
    );
    assert.match(html, /class="tcopy claim-btn"/);
    const forced = [...html.matchAll(/([^{}<>]*)\{[^}]*!important[^}]*\}/g)].map((m) => m[1]!);
    assert.ok(forced.length > 0);
    for (const sel of forced) {
      for (const one of sel.split(",")) {
        if (one.trim().startsWith("button.tcopy")) assert.match(one, /:not\(\.claim-btn\)/, sel);
      }
    }
  });

  // Gold fading into their colour, under near-black words.
  it("its popup's Yes is their colour, flat, with words that read on it", () => {
    const html = renderDocument(
      doc({ plan: "pro", brandColor: "#213A36", paymentDetails: "0111218204\nMpesa" } as never),
      TODAY,
      { token: "a".repeat(32) },
    );
    assert.match(html, /[^{}]*\.confirm-yes[^{}]*\{background:#213A36;box-shadow:none\}/i);
    assert.match(html, /[^{}]*\.confirm-yes[^{}]*\{color:#FFFFFF!important\}/i);
  });
});

describe("one invitation, not two", () => {
  it("leaves a paid invoice to the line under Paid in full", () => {
    const html = renderDocument(doc({ amountPaidKobo: 350_000_00, status: "paid" }), TODAY, { token: "a".repeat(32) });
    assert.doesNotMatch(html, /class="invite"/);
  });
});
