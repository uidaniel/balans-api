/**
 * The Flow JSON Balans publishes to Meta.
 *
 * ---------------------------------------------------------------------------
 * When a Flow, when a button, when a plain sentence
 * ---------------------------------------------------------------------------
 *
 * A Flow is a form. It is the right shape when somebody has to hand over
 * several things they already know — their bank, their account number, their
 * email — and the only work is transcription. Six messages to collect four
 * facts is six chances to drift off, and every one of them is a chargeable
 * message from October 2026.
 *
 * It is the wrong shape for a decision. "Send it?" has three answers and needs
 * no form; three reply buttons are one tap where a Flow is a tap, a screen, a
 * choice and a submit.
 *
 * And it is emphatically wrong for the thing this product exists to do. The
 * promise is that you type "Invoice Tunde 20k for logo" and an invoice comes
 * back. Putting that behind a form with a client field, an amount field and a
 * date picker would rebuild exactly the app nobody wanted to open. The
 * conversation is the feature; the Flow is for the paperwork around it.
 *
 * So:
 *   - Flow    — onboarding, editing business details. Several known facts.
 *   - Buttons — a decision with up to three answers.
 *   - List    — a choice among four to ten fixed options.
 *   - Words   — anything that is the user's own expression of what they want.
 *
 * ---------------------------------------------------------------------------
 * The exception: an invoice with terms on it
 * ---------------------------------------------------------------------------
 *
 * "Invoice Tunde 20k for logo" must never open a form, for the reason above.
 * But this arrived from a real user:
 *
 *   "Invoice daniel 250k for website development, it is project running from
 *    1st of october to like the 3rd week and there will be milestones,
 *    3 payment shared equally"
 *
 * The draft that came back had the whole sentence as its description, the
 * wrong date, and no milestones at all. Every correction is another sentence
 * to misread, so it stayed wrong.
 *
 * That is where a form earns its place — not as the front door, but as what
 * the front door falls back to. The invoice Flow below is never the first
 * thing anybody sees. It opens when somebody asks for it by name, or when
 * they are correcting a draft that has terms on it. Simple invoices, which
 * are most invoices, never meet it.
 *
 * ---------------------------------------------------------------------------
 * Why navigate rather than data_exchange
 * ---------------------------------------------------------------------------
 *
 * A Flow can call our server between screens, which would let the bank
 * account be resolved and its name shown before the form closes. That needs a
 * published RSA key, signed request decryption and an endpoint Meta can reach,
 * and it buys one thing: confirming the account name inside the form instead
 * of in the chat a second later.
 *
 * The chat can do that confirmation with two buttons, which already work. So
 * these Flows are `navigate`: they collect, they close, and the verification
 * happens in the conversation where it is already understood.
 *
 * Except setup, since 26 September 2026. A mistyped account number came back
 * as two messages and a form that had to be filled in again from nothing, so
 * the setup Flow now does ask the bank before it closes (whatsapp/flows/
 * endpoint.ts). The others have nothing to ask.
 */

import { readFileSync } from "node:fs";
import { bankOptions, mfbOptions } from "./banks.ts";
import { PAY_METHODS } from "./pay-methods.ts";
import { defaults, env } from "../../config.ts";
import { formatNaira } from "../../../core/totals.ts";
import { CURRENCIES, INFO, type Currency } from "../../../core/currency.ts";
import { DEFAULT_TEMPLATE, TEMPLATES } from "../../pdf/templates.ts";
import { TERMS_LABEL, TERMS_WORDING } from "../../legal/consent.ts";

/** The marketing site, which owns the legal documents. */
const site = env.SITE_URL.replace(/[/]$/, "");

/**
 * The gold tick at the top of "You're set up" (31 October 2026). A Flow can
 * only show an image carried inside its own JSON, as base64, so it is kept
 * small: 300px, transparent, so it sits on the light and the dark form alike.
 */
const SETUP_TICK = readFileSync(new URL("../../../assets/brand/setup-tick.png", import.meta.url)).toString("base64");

/** The gold shield, at the end of a bank change: the same treatment, about safety. */
const BANK_SHIELD = readFileSync(new URL("../../../assets/brand/bank-shield.png", import.meta.url)).toString("base64");

/*
 * Meta validates against this and rejects anything it has retired.
 *
 * Probed against the live API on 22 September 2026: 5.0 and below are refused,
 * 5.1 through 7.1 are accepted. Taking the newest, because the floor keeps
 * rising and a Flow pinned to the oldest thing that still works is a Flow that
 * stops working without anybody touching it.
 */
const VERSION = "7.1";

export type FlowDefinition = {
  /** Our name for it, and the key we store the published id under. */
  key: string;
  /** Shown in the Flows list in Meta's UI. */
  name: string;
  categories: string[];
  /** Whether it calls /flows/endpoint, which publishing has to point it at. */
  endpoint?: boolean;
  json: unknown;
};

/* -------------------------------------------------------------------------- */
/* Onboarding                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Setup, start to finish, inside one form.
 *
 * In the order a person is ready for each thing:
 *
 *   BUSINESS  the name on the invoices
 *   PAYOUT    the bank and the account, checked with the bank on the spot
 *   MFB       only for somebody who picked "Other microfinance bank"
 *   CONFIRM   the name the bank gave, "the details above are correct", and
 *             the terms
 *   DONE      it worked
 *
 * The email and its 6-digit code came between BUSINESS and PAYOUT until 31
 * October 2026, and more than half of everybody who signed up stopped at the
 * code. The email is now asked for in the chat after the first invoice, and
 * confirmed by a link (email/confirm.ts).
 *
 * Every step asks the endpoint, so a wrong code or an account the bank does
 * not know is said on the same screen, with everything still filled in. The
 * chat sends one message when it closes. Every payload carries form_version
 * "3", which is how the endpoint tells this form from older copies that may
 * still be open on somebody's phone.
 */
const onboarding: FlowDefinition = {
  key: "onboarding",
  name: "Balans onboarding",
  categories: ["SIGN_UP"],
  endpoint: true,
  json: {
    version: VERSION,
    data_api_version: "3.0",
    routing_model: {
      // Outside Nigeria the business leads to ABROAD instead of the bank
      // screens. No email code since 31 October 2026 (see below).
      BUSINESS: ["PAYOUT", "ABROAD"],
      // TERMS: "Skip for now", with no bank account (31 October 2026).
      PAYOUT: ["MFB", "CONFIRM", "TERMS"],
      TERMS: ["DONE"],
      MFB: ["CONFIRM"],
      CONFIRM: ["DONE"],
      ABROAD: ["DONE"],
      DONE: [],
    },
    screens: [
      {
        // No data: the form opens here with none, and a screen that declares
        // data must be given it. The name is required, and the question
        // above the box is answered with one, so it is taken as typed. The
        // box said "Business" until 1 November 2026, and some people
        // answered that with a greeting or a sentence about their work.
        // "Business name" wraps in the label column, so the question is the
        // heading, which runs the full width, and the box just says "Name".
        id: "BUSINESS",
        title: "Your business",
        terminal: false,
        layout: {
          type: "SingleColumnLayout",
          children: [
            { type: "TextSubheading", text: "What's the name of your business?" },
            { type: "TextBody", text: "Your clients see it at the top of every invoice." },
            {
              type: "Form",
              name: "business_form",
              children: [
                {
                  type: "TextInput",
                  name: "business_name",
                  label: "Name",
                  "helper-text": "Like Tunde Studio. Your own name works too.",
                  required: true,
                  "input-type": "text",
                  "max-chars": 80,
                },
                {
                  type: "Footer",
                  label: "Next",
                  "on-click-action": {
                    name: "data_exchange",
                    // "4": the name alone. The endpoint still answers "3",
                    // with its email, for a form opened before the change.
                    payload: { business_name: "${form.business_name}", form_version: "4" },
                  },
                },
              ],
            },
          ],
        },
      },
      payoutScreen("onboarding"),
      termsOnlyScreen(),
      mfbScreen("onboarding"),
      confirmScreen("onboarding"),
      abroadScreen(),
      {
        /*
         * Everything is already done by the time this shows: the email
         * proved, the account saved, the terms recorded. The button only
         * closes the form, and the one message the chat sends after it is the
         * way into a first invoice. Closing with the cross loses nothing but
         * that message.
         */
        id: "DONE",
        title: "You're set up",
        terminal: true,
        success: true,
        data: {
          account_name: { type: "string", __example__: "KEMI ADEYEMI" },
          account_line: { type: "string", __example__: "GTBank · 0123456789" },
        },
        layout: {
          type: "SingleColumnLayout",
          children: [
            { type: "Image", src: SETUP_TICK, width: 120, height: 120, "scale-type": "contain", "alt-text": "Done" },
            { type: "TextHeading", text: "You're all set" },
            { type: "TextBody", text: "You are ready to send invoices." },
            { type: "TextSubheading", text: "Clients pay into" },
            { type: "TextBody", text: "${data.account_name}" },
            { type: "TextCaption", text: "${data.account_line}" },
            {
              type: "Footer",
              label: "Start invoicing",
              "on-click-action": { name: "complete", payload: { done: "1" } },
            },
          ],
        },
      },
    ],
  },
};

/*
 * The screens both account forms share.
 *
 * Setup and a later bank change ask the same questions — which bank, whose
 * account, prove it is you — and a difference between them would be somebody
 * learning one form and being surprised by the other. What differs is what is
 * carried (an existing user's current account), whether the terms are on
 * CONFIRM, and where the code comes: first in setup, last in a change, where
 * it is the thing that lets the money move.
 */

type AccountForm = "onboarding" | "payout_change";

/**
 * Setup outside Nigeria (Phase 3, October 2026), after the email code.
 *
 * There is no bank anywhere else Balans can check an account with, so
 * nothing is looked up: they say how they are paid and type the details,
 * which are printed on their invoices as given. The terms are agreed here,
 * since this screen stands where CONFIRM does for a Nigerian account.
 */
function abroadScreen(): Record<string, unknown> {
  return {
    id: "ABROAD",
    title: "How you get paid",
    terminal: false,
    data: { error_messages: errorsFor("pay_method", "pay_details", "agreed") },
    layout: {
      type: "SingleColumnLayout",
      children: [
        /*
         * One box, no list of services (3 November 2026): how they are paid
         * is theirs to say. Optional: skipped, it is asked for with their
         * first invoice (the payment screen's Details box, or the chat).
         */
        { type: "TextSubheading", text: "How do your clients pay you? It goes on every invoice, as you write it." },
        {
          type: "EmbeddedLink",
          text: "Read the Terms of use",
          "on-click-action": { name: "open_url", url: `${site}/terms` },
        },
        {
          type: "EmbeddedLink",
          text: "Read the Privacy Notice",
          "on-click-action": { name: "open_url", url: `${site}/privacy` },
        },
        {
          type: "Form",
          name: "abroad_form",
          "error-messages": "${data.error_messages}",
          children: [
            /*
             * Named, with examples (3 December 2026). "Details" with "you can
             * add this later" under it read as optional extra, and a sender
             * in Kenya set up without it and said they were never asked for
             * how they get paid. The examples are the ways people abroad
             * actually are: mobile money, a local bank, PayPal.
             */
            {
              type: "TextArea",
              name: "pay_details",
              label: "Pay me via",
              "helper-text": "E.g. M-Pesa 0712 345 678, Equity Bank 0123456789 or PayPal you@email.com",
              required: false,
              "max-length": 600,
            },
            { type: "OptIn", name: "agreed", label: TERMS_LABEL, required: true },
            // Unticked, and not required (3 November 2026): updates need a yes.
            { type: "OptIn", name: "updates", label: "Send me occasional updates from Balans", required: false },
            {
              type: "Footer",
              label: "Finish setup",
              "on-click-action": {
                name: "data_exchange",
                payload: {
                  pay_details: "${form.pay_details}",
                  agreed: "${form.agreed}",
                  updates: "${form.updates}",
                  terms_wording: TERMS_WORDING,
                  form_version: "3",
                },
              },
            },
          ],
        },
      ],
    },
  };
}

/** The Form's `error-messages`, keyed by field. Empty until something is wrong. */
function errorsFor(...fields: string[]) {
  return {
    type: "object",
    properties: Object.fromEntries(fields.map((f) => [f, { type: "string" }])),
    __example__: {},
  };
}

/** Marks every setup payload, so the endpoint answers this form and not an older one. */
function v3(form: AccountForm): Record<string, string> {
  return form === "onboarding" ? { form_version: "3" } : {};
}

/**
 * The bank and the account. One list, one box.
 *
 * WhatsApp holds 200 options in a dropdown and Paystack lists 287 banks, 190
 * of them microfinance. So this list has every commercial bank and fintech and
 * the microfinance banks people know by name, and a last row, "Other
 * microfinance bank", which is the only way to the screen that lists the rest.
 */
function payoutScreen(form: AccountForm): Record<string, unknown> {
  const change = form === "payout_change";
  return {
    id: "PAYOUT",
    title: change ? "Change payout account" : "Where money lands",
    terminal: false,
    data: {
      ...(change ? { current_line: { type: "string", __example__: "Access Bank · ····4321 · KEMI ADEYEMI" } } : {}),
      error_messages: errorsFor("account_number"),
    },
    layout: {
      type: "SingleColumnLayout",
      children: [
        ...(change
          ? [
              { type: "TextSubheading", text: "Payments go to" },
              { type: "TextBody", text: "${data.current_line}" },
            ]
          : [{ type: "TextSubheading", text: "Your clients pay straight into this account." }]),
        {
          type: "Form",
          name: "payout_form",
          "error-messages": "${data.error_messages}",
          children: [
            {
              type: "Dropdown",
              name: "bank",
              label: change ? "New bank" : "Bank",
              required: true,
              "data-source": bankOptions(),
            },
            {
              type: "TextInput",
              name: "account_number",
              label: "Account",
              "helper-text": "Your 10-digit account number.",
              required: true,
              "input-type": "number",
              "max-chars": 10,
            },
            {
              type: "Footer",
              label: "Check account",
              "on-click-action": {
                name: "data_exchange",
                payload: {
                  ...(change ? { current_line: "${data.current_line}" } : {}),
                  bank: "${form.bank}",
                  account_number: "${form.account_number}",
                  ...v3(form),
                },
              },
            },
          ],
        },
        // Setup only: the account can wait (31 October 2026). A link rather
        // than a second button, because a screen has one footer, and outside
        // the form so its required boxes do not hold it back.
        ...(change
          ? []
          : [
              { type: "EmbeddedLink", text: "Skip for now", "on-click-action": { name: "navigate", next: { type: "screen", name: "TERMS" }, payload: {} } },
              { type: "TextCaption", text: "Your client needs this to pay you. You can add it later." },
            ]),
      ],
    },
  };
}

/**
 * The terms, for somebody who skipped the bank (31 October 2026): CONFIRM
 * without an account on it. Setup is finished here all the same; the first
 * invoice asks for the account, and "add bank" adds it any time.
 */
function termsOnlyScreen(): Record<string, unknown> {
  return {
    id: "TERMS",
    title: "Before you finish",
    terminal: false,
    layout: {
      type: "SingleColumnLayout",
      children: [
        { type: "TextBody", text: "You can add your bank account later: send add bank in the chat. Your client needs it to pay you." },
        { type: "EmbeddedLink", text: "Read the Terms of use", "on-click-action": { name: "open_url", url: `${site}/terms` } },
        { type: "EmbeddedLink", text: "Read the Privacy Notice", "on-click-action": { name: "open_url", url: `${site}/privacy` } },
        {
          type: "Form",
          name: "terms_form",
          children: [
            { type: "OptIn", name: "agreed", label: TERMS_LABEL, required: true },
            { type: "OptIn", name: "updates", label: "Send me occasional updates from Balans", required: false },
            {
              type: "Footer",
              label: "Finish setup",
              "on-click-action": {
                name: "data_exchange",
                payload: { agreed: "${form.agreed}", updates: "${form.updates}", terms_wording: TERMS_WORDING, skipped_bank: "1", form_version: "4" },
              },
            },
          ],
        },
      ],
    },
  };
}

/** For "Other microfinance bank" only: all 190, which fit in a list of their own. */
function mfbScreen(form: AccountForm): Record<string, unknown> {
  return {
    id: "MFB",
    title: "Your microfinance bank",
    terminal: false,
    data: {
      account_number: { type: "string", __example__: "0123456789" },
      error_messages: errorsFor("mfb_bank"),
    },
    layout: {
      type: "SingleColumnLayout",
      children: [
        { type: "TextSubheading", text: "Which microfinance bank is it?" },
        { type: "TextCaption", text: "For account number" },
        { type: "TextBody", text: "${data.account_number}" },
        {
          type: "Form",
          name: "mfb_form",
          "error-messages": "${data.error_messages}",
          children: [
            {
              type: "Dropdown",
              name: "mfb_bank",
              label: "Bank",
              required: true,
              "data-source": mfbOptions(),
            },
            {
              type: "Footer",
              label: "Check account",
              "on-click-action": {
                name: "data_exchange",
                payload: { mfb_bank: "${form.mfb_bank}", account_number: "${data.account_number}", ...v3(form) },
              },
            },
          ],
        },
      ],
    },
  };
}

/**
 * "Is this you?", answered by ticking.
 *
 * The chat used to ask this afterwards ("That account is ADA OKON at GTBank.
 * Is that you?"). Here it is asked where the answer can still be changed: the
 * back arrow is the "not me", and it returns to the form with everything
 * still in it. The tick is a bank app's "the details above are correct" —
 * nobody moves money on a name they have not been made to look at.
 */
function confirmScreen(form: AccountForm): Record<string, unknown> {
  const setup = form === "onboarding";
  return {
    id: "CONFIRM",
    title: "Confirm account",
    terminal: false,
    data: {
      account_name: { type: "string", __example__: "KEMI ADEYEMI" },
      account_line: { type: "string", __example__: "GTBank · 0123456789" },
      error_messages: errorsFor(...(setup ? ["confirmed", "agreed"] : ["confirmed"])),
    },
    layout: {
      type: "SingleColumnLayout",
      children: [
        { type: "TextSubheading", text: "Account name" },
        { type: "TextHeading", text: "${data.account_name}" },
        { type: "TextSubheading", text: "Bank and account number" },
        { type: "TextBody", text: "${data.account_line}" },
        {
          type: "TextCaption",
          text: setup
            ? "Not you? Go back and check the bank and the account number."
            : "Your invoices will show it straight away, unpaid ones included.",
        },
        ...(setup
          ? [
              {
                type: "EmbeddedLink",
                text: "Read the Terms of use",
                "on-click-action": { name: "open_url", url: `${site}/terms` },
              },
              {
                type: "EmbeddedLink",
                text: "Read the Privacy Notice",
                "on-click-action": { name: "open_url", url: `${site}/privacy` },
              },
            ]
          : []),
        {
          type: "Form",
          name: "confirm_form",
          "error-messages": "${data.error_messages}",
          children: [
            { type: "OptIn", name: "confirmed", label: "The details above are correct", required: true },
            ...(setup
              ? [
                  { type: "OptIn", name: "agreed", label: TERMS_LABEL, required: true },
                  { type: "OptIn", name: "updates", label: "Send me occasional updates from Balans", required: false },
                ]
              : []),
            {
              type: "Footer",
              label: setup ? "Finish setup" : "Send code",
              "on-click-action": {
                name: "data_exchange",
                payload: {
                  account_name: "${data.account_name}",
                  account_line: "${data.account_line}",
                  confirmed: "${form.confirmed}",
                  ...(setup ? { agreed: "${form.agreed}", updates: "${form.updates}", terms_wording: TERMS_WORDING } : {}),
                  ...v3(form),
                },
              },
            },
          ],
        },
      ],
    },
  };
}

/**
 * The code from the email, typed into a box rather than into the chat.
 *
 * The typed code was where people got lost: the chat asked for it, they went
 * to their inbox, came back, and the message they needed was three bubbles
 * up. Here the box is waiting, a wrong code is said under it, and "Send a new
 * code" is on the same screen rather than a word to remember to type.
 */
function codeScreen(form: AccountForm): Record<string, unknown> {
  return {
    id: "CODE",
    title: "Check your email",
    terminal: false,
    data: {
      email: { type: "string", __example__: "kemi@studio.ng" },
      masked_email: { type: "string", __example__: "k***@studio.ng" },
      notice: { type: "string", __example__: "" },
      has_notice: { type: "boolean", __example__: false },
      error_messages: errorsFor("code"),
    },
    layout: {
      type: "SingleColumnLayout",
      children: [
        { type: "TextSubheading", text: "We sent a 6-digit code to" },
        { type: "TextBody", text: "${data.masked_email}" },
        { type: "TextCaption", text: "${data.notice}", visible: "${data.has_notice}" },
        {
          type: "Form",
          name: "code_form",
          "error-messages": "${data.error_messages}",
          children: [
            {
              type: "TextInput",
              name: "code",
              label: "Code",
              "helper-text": "Check spam if it is not in your inbox.",
              required: true,
              "input-type": "number",
              "max-chars": 6,
            },
            {
              type: "Footer",
              label: form === "onboarding" ? "Verify email" : "Confirm change",
              "on-click-action": {
                name: "data_exchange",
                payload: { code: "${form.code}", email: "${data.email}", ...v3(form) },
              },
            },
          ],
        },
        {
          type: "EmbeddedLink",
          text: "Send a new code",
          "on-click-action": {
            name: "data_exchange",
            payload: { resend: "1", email: "${data.email}", ...v3(form) },
          },
        },
      ],
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Changing the bank (PRD F17)                                                */
/* -------------------------------------------------------------------------- */

/**
 * The payout account, changed inside a form rather than across a chat.
 *
 * F17's four protections, in the order the chat applied them: the account
 * named by the bank before anything moves, a code to the verified email, the
 * alert to WhatsApp and email, and the 24-hour delay.
 */
const payoutChange: FlowDefinition = {
  key: "payout_change",
  name: "Balans payout account",
  categories: ["OTHER"],
  endpoint: true,
  json: {
    version: VERSION,
    data_api_version: "3.0",
    routing_model: {
      PAYOUT: ["MFB", "CONFIRM"],
      MFB: ["CONFIRM"],
      CONFIRM: ["CODE"],
      CODE: ["DONE"],
      DONE: [],
    },
    screens: [
      payoutScreen("payout_change"),
      mfbScreen("payout_change"),
      confirmScreen("payout_change"),
      codeScreen("payout_change"),
      {
        id: "DONE",
        title: "Change scheduled",
        terminal: true,
        success: true,
        data: {
          account_name: { type: "string", __example__: "KEMI ADEYEMI" },
          account_line: { type: "string", __example__: "GTBank · ····6789" },
          effective_line: {
            type: "string",
            __example__: "Your invoices show this account now, unpaid ones included.",
          },
        },
        layout: {
          type: "SingleColumnLayout",
          children: [
            { type: "Image", src: BANK_SHIELD, width: 120, height: 120, "scale-type": "contain", "alt-text": "Done" },
            { type: "TextHeading", text: "Change scheduled" },
            { type: "TextSubheading", text: "New payout account" },
            { type: "TextBody", text: "${data.account_name}" },
            { type: "TextCaption", text: "${data.account_line}" },
            { type: "TextBody", text: "${data.effective_line}" },
            {
              type: "TextCaption",
              text: "We have sent a security alert to your WhatsApp and email. If this was not you, reply STOP to it now.",
            },
            {
              type: "Footer",
              label: "Done",
              "on-click-action": { name: "complete", payload: { done: "1" } },
            },
          ],
        },
      },
    ],
  },
};

/* -------------------------------------------------------------------------- */
/* Editing business details                                                   */
/* -------------------------------------------------------------------------- */

/**
 * One screen. Everything that prints on an invoice but the bank.
 *
 * Changing these through the chat means naming the field, then giving the
 * value, then doing it again for the next one. A form shows what is there now
 * and lets somebody fix the one thing that is wrong — which is what "edit"
 * means and what the conversational version never quite managed.
 *
 * The current values arrive as `data`, so the fields open filled in.
 */
const businessDetails: FlowDefinition = {
  key: "business_details",
  name: "Balans business details",
  categories: ["OTHER"],
  json: {
    version: VERSION,
    screens: [
      {
        id: "DETAILS",
        title: "Business details",
        terminal: true,
        success: true,
        data: {
          business_name: { type: "string", __example__: "Kemi Adeyemi Studio" },
          email: { type: "string", __example__: "kemi@studio.ng" },
          address: { type: "string", __example__: "Lekki Phase 1, Lagos" },
          tin: { type: "string", __example__: "" },
          invoice_start: { type: "number", __example__: 1 },
        },
        layout: {
          type: "SingleColumnLayout",
          children: [
            {
              type: "TextSubheading",
              text: "Change anything here and it shows on your next invoice.",
            },
            {
              type: "Form",
              name: "details_form",
              // Starting values belong to the form, not to each input: at 7.1
              // `init-value` on a TextInput is rejected outright.
              "init-values": {
                business_name: "${data.business_name}",
                email: "${data.email}",
                address: "${data.address}",
                tin: "${data.tin}",
                invoice_start: "${data.invoice_start}",
              },
              children: [
                {
                  type: "TextInput",
                  name: "business_name",
                  label: "Name",
                  required: true,
                  "input-type": "text",
                  "max-chars": 80,
                },
                {
                  type: "TextInput",
                  name: "email",
                  label: "Email",
                  required: true,
                  "input-type": "email",
                  "max-chars": 120,
                },
                {
                  type: "TextInput",
                  name: "address",
                  label: "Address",
                  "helper-text": "Optional. Printed under your name.",
                  required: false,
                  "input-type": "text",
                  "max-chars": 120,
                },
                {
                  type: "TextInput",
                  name: "tin",
                  label: "Tax ID",
                  "helper-text": "Optional. Your TIN, if clients ask for it.",
                  required: false,
                  "input-type": "text",
                  "max-chars": 30,
                },
                {
                  type: "TextInput",
                  name: "invoice_start",
                  label: "Invoice no",
                  // The reason anybody touches this, said plainly. Somebody
                  // moving from a paper book or another tool needs their
                  // numbering to carry on rather than restart at 1.
                  "helper-text": "The number your next invoice takes. Raise it to carry on from another tool.",
                  required: false,
                  "input-type": "number",
                  "max-chars": 10,
                },
                {
                  type: "Footer",
                  label: "Save",
                  "on-click-action": {
                    name: "complete",
                    payload: {
                      business_name: "${form.business_name}",
                      email: "${form.email}",
                      address: "${form.address}",
                      tin: "${form.tin}",
                      invoice_start: "${form.invoice_start}",
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  },
};

/* -------------------------------------------------------------------------- */
/* An invoice with terms on it                                                */
/* -------------------------------------------------------------------------- */

/**
 * How the money is broken up, as a fixed list rather than a number field.
 *
 * A percentage box and a "how many payments" box would need conditional
 * visibility to avoid asking for both at once, and a free number field invites
 * "0", "1" and "150" — every one of which `shapeFor` has to refuse after the
 * form has already closed and the user has stopped paying attention. A fixed
 * list cannot express a refusable answer.
 *
 * It is short on purpose. An unusual split — 35% up front, seven stages — is
 * exactly what a sentence is better at, and the sentence still works.
 */
// Everything but one payment is Pro (29 September 2026), and says so on the
// option: a Free user who picks one gets a one-payment draft and a note why.
// Titles stay within the 30 characters a Flow dropdown shows.
export const PLANS = [
  { id: "one", title: "One payment", description: "The full amount, once" },
  { id: "deposit_25", title: "25% deposit + balance", description: "A quarter now, the rest on the due date" },
  { id: "deposit_50", title: "50% deposit + balance", description: "Half now, the rest on the due date" },
  { id: "split_2", title: "2 equal payments", description: "Two parts of the same amount" },
  { id: "split_3", title: "3 equal payments", description: "Three parts of the same amount" },
  { id: "split_4", title: "4 equal payments", description: "Four parts of the same amount" },
  { id: "split_6", title: "6 equal payments", description: "Six parts of the same amount" },
  // Any deposit, as an amount or a percent, typed in the Deposit box under
  // this list (13 October 2026). Last, so the common answers come first.
  { id: "deposit_custom", title: "Custom deposit + balance", description: "Type the deposit below. The rest on the due date." },
] as const;

export type PlanId = (typeof PLANS)[number]["id"];

/** What a chosen plan means, in the words `shapeFor` already reads. */
export function splitForPlan(id: string | null | undefined): {
  depositPercent: number | null;
  instalments: number | null;
} {
  const deposit = /^deposit_(\d+)$/.exec(id ?? "");
  if (deposit) return { depositPercent: Number(deposit[1]), instalments: null };

  const split = /^split_(\d+)$/.exec(id ?? "");
  if (split) return { depositPercent: null, instalments: Number(split[1]) };

  return { depositPercent: null, instalments: null };
}

/** The list id for a plan, so an edit form opens on the answer already given. */
export function planIdFor(o: {
  depositPercent?: number | null;
  depositKobo?: number | null;
  instalments?: number | null;
}): PlanId {
  const known = new Set<string>(PLANS.map((p) => p.id));

  if (o.depositPercent != null) {
    const id = `deposit_${o.depositPercent}`;
    // A 35% deposit typed as a sentence has no entry here. The form opens on
    // "One payment" rather than on a wrong answer, and the draft keeps its 35%
    // unless the user actually picks something else.
    if (known.has(id)) return id as PlanId;
    // Any other percent goes in the Deposit box under the list.
    if (o.depositPercent > 0 && o.depositPercent < 100) return "deposit_custom";
  }
  if (o.depositKobo != null && o.depositKobo > 0) return "deposit_custom";

  if (o.instalments != null) {
    const id = `split_${o.instalments}`;
    if (known.has(id)) return id as PlanId;
  }

  return "one";
}

/* -------------------------------------------------------------------------- */
/* Line items                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The items after the first, one screen each.
 *
 * Words rather than digits because a Flow screen id and a field name may only
 * contain letters and underscores — `ITEM_2` is refused on upload.
 *
 * Four extra is a judgement, not a limit of the format. It covers the invoices
 * people actually build a line at a time, and the sentence path still takes up
 * to twenty for anything longer. Every screen exists in the JSON whether it is
 * reached or not, so the cost of raising this is paid by every invoice.
 */
/**
 * The items after the first, and the screens that hold them.
 *
 * The shape of this changed completely on 23 September 2026, after three
 * rounds of "Something went wrong. Try again later." on a real phone, and the
 * reason is worth writing down because Meta's validator will not tell you.
 *
 * The form used to be one screen that reshaped itself: a `Switch` per item
 * decided which boxes appeared, a count decided which button, and the Form's
 * `init-values` named all eight item fields so the boxes would come back
 * filled. That last part is the bug. `init-values` may only name fields that
 * are *on the screen*, and a field inside a `Switch` branch that did not match
 * is not on the screen. Publishing is happy \u2014 every name exists somewhere in
 * the JSON, which is all the validator checks, confirmed by probe. The phone
 * is not, and it does not say so until the next tap, which is what made this
 * so hard to see: the screen you are staring at when it breaks is not the
 * screen that broke it.
 *
 * So nothing is conditional any more. There is one screen per number of items
 * \u2014 WORK_ONE through WORK_FIVE \u2014 and each renders exactly the boxes it has,
 * names exactly those in `init-values`, and reads exactly those back out of
 * the form. Adding an item is a move to the next screen; removing one is a
 * move to the previous. No Switch, no flags, no count field, no second copy of
 * an amount to work around a type, and no router screen in the middle \u2014 which
 * also gives back the tap that used to cost.
 *
 * Eleven screens instead of nine. Fifteen publish fine (probed), and screen
 * ids may hold letters and underscores only, which is why they are words.
 */
export const EXTRA_ITEMS = ["two", "three", "four", "five"] as const;

/** Item counts as words, for screen ids. `TOTALS[n - 1]` names n items. */
const TOTALS = ["ONE", "TWO", "THREE", "FOUR", "FIVE"] as const;

/** Field names for one item, in the order they appear on the screen. */
export const itemFields = (w: string): { description: string; qty: string; amount: string } => ({
  description: `item_${w}_description`,
  qty: `item_${w}_qty`,
  amount: `item_${w}_amount`,
});

/**
 * The Quantity box, the same on every item.
 *
 * Optional, and empty means one, which is nearly every line anybody bills.
 * The sentence always read quantities ("4 interior stills at 20k") and the
 * PDF, the page and the summary always printed them; only the form could not
 * say one, so an invoice built there billed "4 stills" as a single line at
 * the total.
 *
 * Above Amount, because it changes what Amount means: with a quantity, Amount
 * is the price of one. The helper says so here rather than under Amount,
 * whose line is already taken by the currency (see `amount_help`).
 */
const QTY_LABEL = "Quantity";
const QTY_HELP = "Fill in to bill per unit. Amount is then the price for one.";
const QTY_CHARS = 8;

/** The screen that collects one item. Letters and underscores only. */
export const itemScreenId = (w: string): string => `ITEM_${w.toUpperCase()}`;

/**
 * The form screen that shows exactly this many items.
 *
 * `items` counts the first one too, so it runs 1 to 5. WORK is the separate
 * entry copy; see `formScreen`.
 */
export const formScreenId = (items: number): string => `WORK_${TOTALS[items - 1]}`;

/**
 * The same form, for opening a draft that already has two to five items
 * (2 November 2026). Meta opens a form only on a screen nothing in it leads
 * to, and WORK_TWO upwards are where adding and removing items lead, so a
 * two-item draft's "Change it" was refused and fell back to asking in words.
 * These copies are only ever opened on; their links go to the usual screens.
 */
export const editScreenId = (items: number): string => `EDIT_${TOTALS[items - 1]}`;

/*
 * The first two pages again, with nothing filled in, for a new document.
 *
 * WhatsApp checks a Form's `init-values` the moment the screen opens, so a
 * required box started on "" is a box shown in red before anybody has
 * touched it: Client and Item both did, on every new invoice. These copies
 * have no `init-values` at all. The originals keep theirs for editing a
 * draft, where every required value is there to put back.
 */
export const FRESH_WHO = "WHO_NEW";
export const FRESH_WORK = "WORK_NEW";

/** The extra items a screen showing `items` items has: 0 to 4 of them. */
const extrasOf = (items: number): readonly string[] => EXTRA_ITEMS.slice(0, items - 1);

/**
 * What a document is, minus the items after the first.
 *
 * `numbers` is how the first item's two number boxes are declared: numbers on
 * WORK, which initialises them as number inputs, and strings everywhere else,
 * which is all a form ever returns. See `formScreen`.
 */
const CURRENCIES_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      description: { type: "string" },
      enabled: { type: "boolean" },
    },
  },
  __example__: [
    { id: "NGN", title: "Naira (₦)", description: "", enabled: true },
    { id: "USD", title: "US Dollar ($)", description: "Upgrade to Pro to get paid in dollars.", enabled: false },
  ],
};

/** Saved clients, as the first page lists them. */
const CHOICES_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      description: { type: "string" },
    },
  },
  __example__: [
    { id: "4f1c2a9e-0000-4000-8000-000000000001", title: "Zenith Homes", description: "pay@zenith.ng" },
    { id: "4f1c2a9e-0000-4000-8000-000000000002", title: "Tunde Bakare", description: "+234 803 000 0000" },
  ],
};

/** The "Paid by" choices, each with a small icon beside it. */
const PAY_BY_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      description: { type: "string" },
      image: { type: "string" },
      "alt-text": { type: "string" },
    },
  },
  __example__: [{ id: "link", title: "Balans payment link", description: "Your client pays by card. Verify once." }],
};

/** The screen that lists saved clients, for a new document from somebody who has any. */
export const CLIENTS_SCREEN = "CLIENTS";
/** The blank client page that "Someone new" on CLIENTS leads to. */
export const NEW_CLIENT_WHO = "WHO_TYPED";

const carriedData = (numbers: "string" | "number"): Record<string, unknown> => ({
  // How a non-naira invoice is paid, a draft's own when it has one. Chosen on
  // PAYMENT, where the server shows the box only for other currencies.
  pay_by: { type: "string", __example__: "" },
  /*
   * A saved client picked on CLIENTS (2 November 2026): its id, with the name
   * and the rest left empty, and filled in from the database when the form
   * comes back. Empty when the client was typed.
   */
  client_id: { type: "string", __example__: "" },
  client_name: { type: "string", __example__: "Daniel Uwak" },
  client_email: { type: "string", __example__: "" },
  client_phone: { type: "string", __example__: "" },
  description: { type: "string", __example__: "Website design" },
  qty:
    numbers === "number"
      ? { type: "number", __example__: 1 }
      : { type: "string", __example__: "" },
  amount:
    numbers === "number"
      ? { type: "number", __example__: 250000 }
      : { type: "string", __example__: "250000" },
  due_date: { type: "string", __example__: "" },
  plan: { type: "string", __example__: "one" },
  notes: { type: "string", __example__: "" },
  // The Deposit box under "Custom deposit": "30%" or "100000". A string, as
  // everything a form returns is.
  deposit: { type: "string", __example__: "" },
  // Under the Deposit box: what it takes, and the deposit the draft has now.
  deposit_help: { type: "string", __example__: "An amount like 100000, or a percent like 30%." },
  title: { type: "string", __example__: "" },
  // "true" or "false": a choice on PAYMENT since 2 November 2026, not a tick box.
  vat: { type: "string", __example__: "false" },
  /*
   * The design list on the last screen, and the one it opens on: theirs.
   * Built for whoever opens the form (`designOptions`), because Free sees
   * the Pro designs greyed out (13 October 2026).
   */
  designs: CURRENCIES_SCHEMA,
  design: { type: "string", __example__: "classic" },
  /*
   * Today, as the date picker's floor, so nobody can make an invoice due
   * last week by scrolling one notch too far. Set by whoever opens the form;
   * the Flow has no clock of its own.
   */
  today: { type: "string", __example__: "2026-09-26" },
  /*
   * What the invoice is priced in (International PRD section 5).
   *
   * Empty means naira, which is nearly every invoice and every free account.
   * It cannot be pre-selected: [Probe, 24 Sep 2026] Meta rejects `init-value`
   * on a Dropdown outright — "Property 'init-value' is not allowed in
   * 'Dropdown' component" — so an empty string is the only default there is,
   * and the handler has to read it as naira.
   */
  currency: { type: "string", __example__: "" },
  /*
   * Whether to show the currency box at all.
   *
   * [Probe, 24 Sep 2026] `visible` bound to data is accepted at version 7.1,
   * and the acceptance means something: Meta names a property it does not
   * know and refuses it — "Property 'visible_nonsense_xyz' is not allowed in
   * 'Dropdown' component" — so a property it accepts silently is one it
   * recognises. The same trap Paystack sets, checked the same way.
   *
   * Off for everyone but Pro. Dollars and pounds are a Pro feature, and a box
   * that exists only to be ignored is a cost paid by every freelancer sending
   * an ordinary naira invoice.
   */
  can_bill_abroad: { type: "boolean", __example__: false },
  /*
   * Whether the box is on the screen at all, and what is in its list.
   *
   * Separate from `can_bill_abroad` because Free sees the box too, with only
   * naira choosable (see `currencyOptions`). A form opened from a message
   * older than these keys has neither, and keeps the box hidden.
   */
  show_currency: { type: "boolean", __example__: false },
  currencies: CURRENCIES_SCHEMA,
  /*
   * The line under the Amount box, which cannot be fixed text any more.
   *
   * "Naira, before VAT" is right for almost everybody and flatly wrong above
   * a box somebody has just set to dollars. [Probe] `helper-text` does take a
   * data binding, so it says the true thing in both cases.
   */
  amount_help: { type: "string", __example__: "Before VAT." },
  /*
   * Whether the Phone box can be typed in, and the line under it.
   *
   * Sending the invoice to the client's WhatsApp is Pro. On Free the box is
   * still there, greyed out, with a line saying it comes with Pro: a feature
   * nobody can see is one nobody upgrades for. Off by default; turned on by
   * `openedForPlan` in handle.ts, which is the side that knows the plan.
   */
  can_whatsapp_client: { type: "boolean", __example__: false },
  phone_help: { type: "string", __example__: "WhatsApp delivery comes with Pro." },
});

/**
 * Those same fields in a payload, from wherever this screen holds them.
 *
 * Two sources, because there are two pages: who it is for is typed on WHO
 * and only carried after it, and what it is for is typed on the item pages
 * and only carried before and after them. A field is read from the form on
 * the screen that shows it, so an edit made on the way past is an edit that
 * counts.
 */
const carriedPayload = (who: "form" | "data", from: "form" | "data"): Record<string, string> => ({
  pay_by: "${data.pay_by}",
  client_id: "${data.client_id}",
  client_name: `\${${who}.client_name}`,
  client_email: `\${${who}.client_email}`,
  client_phone: `\${${who}.client_phone}`,
  description: `\${${from}.description}`,
  qty: `\${${from}.qty}`,
  amount: `\${${from}.amount}`,
  due_date: `\${${from}.due_date}`,
  // Chosen on the form screens, so it is read wherever the others are.
  currency: `\${${from}.currency}`,
  // Typed on the work screens, above the first item (9 October 2026).
  title: `\${${from}.title}`,
  // These three are only ever set on TERMS, at the end, so every screen
  // before it is simply carrying them.
  plan: "${data.plan}",
  notes: "${data.notes}",
  deposit: "${data.deposit}",
  deposit_help: "${data.deposit_help}",
  vat: "${data.vat}",
  design: "${data.design}",
  designs: "${data.designs}",
  // Never typed by anybody: decided before the form opens, by who is opening
  // it and when, and every screen is only carrying them.
  today: "${data.today}",
  can_bill_abroad: "${data.can_bill_abroad}",
  show_currency: "${data.show_currency}",
  currencies: "${data.currencies}",
  amount_help: "${data.amount_help}",
  can_whatsapp_client: "${data.can_whatsapp_client}",
  phone_help: "${data.phone_help}",
});

/**
 * What the currency box lists, by plan, with the sender's own money first.
 *
 * Pro can choose any. Free sees them all and can choose naira, with the rest
 * greyed out and a line under each saying what turns them on: the list is
 * where somebody discovers they could be paid in euros, so it is where the
 * upgrade is mentioned. `enabled` on a data-source item is Flow JSON's own
 * greying-out, so nothing unchoosable can come back from the form.
 *
 * `home` is the currency their WhatsApp number suggests (core/home-currency.ts):
 * it goes to the top, then naira, then the rest in a fixed order.
 */
export type CurrencyOption = { id: string; title: string; description?: string; enabled?: boolean };

/**
 * Every design, for the Design box on the form's last screen.
 *
 * Free sees the Pro ones too, greyed out and saying so, for the reason the
 * currency box does: a design nobody can see is one nobody upgrades for.
 */
export function designOptions(pro: boolean): CurrencyOption[] {
  return TEMPLATES.filter((t) => t.ready).map((t) => ({
    id: t.id,
    title: t.name,
    // No "Pro" under each name (20 October 2026): every account has every
    // design, so the label only said something that was not a limit. The
    // note stays on a design somebody actually cannot use.
    ...(t.pro && !pro ? { description: "Comes with Pro." } : {}),
    enabled: pro || !t.pro,
  }));
}

export { DEFAULT_TEMPLATE };

// With the flag first (2 November 2026): it is what people scan a list of
// currencies for. Emoji, not pictures: exact, and native on every phone.
const CURRENCY_TITLES: Record<Currency, string> = {
  NGN: "🇳🇬 Naira (₦)",
  USD: "🇺🇸 US Dollar ($)",
  GBP: "🇬🇧 Pound (£)",
  EUR: "🇪🇺 Euro (€)",
  CAD: "🇨🇦 Canadian Dollar (CA$)",
  AUD: "🇦🇺 Australian Dollar (A$)",
  GHS: "🇬🇭 Ghana Cedi (GH₵)",
  KES: "🇰🇪 Kenyan Shilling (KSh)",
  ZAR: "🇿🇦 SA Rand (R)",
  AED: "🇦🇪 UAE Dirham (AED)",
};

export function currencyOptions(pro: boolean, home: Currency = "NGN", abroad = false): CurrencyOption[] {
  const order: Currency[] = [...new Set<Currency>([home, "NGN", ...CURRENCIES])];
  // Outside Nigeria their own currency is free, as naira is in Nigeria.
  return order.map((c) =>
    c === "NGN" || pro || (abroad && c === home)
      ? { id: c, title: CURRENCY_TITLES[c] }
      : {
          id: c,
          title: CURRENCY_TITLES[c],
          enabled: false,
          description: `Upgrade to Pro to get paid in ${INFO[c].many}.`,
        },
  );
}

/**
 * The list with the option the form opens on always choosable (31 October
 * 2026). A sent dollar invoice changed after Pro had ended opened on USD with
 * USD greyed out, and Meta refused the message: "(#131009) Parameter value is
 * not valid". Only that one is let through; nothing else is unlocked.
 */
export function keepChosen(options: CurrencyOption[], chosen: unknown): CurrencyOption[] {
  return options.map((o) => (o.id === chosen && o.enabled === false ? { id: o.id, title: o.title } : o));
}

/** Some number of extra items, declared. Always strings: a form returns strings. */
function itemData(count: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const w of EXTRA_ITEMS.slice(0, count)) {
    const f = itemFields(w);
    out[f.description] = { type: "string", __example__: "" };
    out[f.qty] = { type: "string", __example__: "" };
    out[f.amount] = { type: "string", __example__: "" };
  }
  return out;
}

/**
 * Some number of extra items in a payload, read from one place.
 *
 * There is no longer a choice to get wrong. A screen showing `count` items
 * reads all `count` of them out of its own form; a screen that is only passing
 * them through reads all of them out of data. The old version took "read the
 * first n from the form and the rest from data", and getting n wrong by one is
 * how the form died last time.
 */
function itemPayload(count: number, from: "form" | "data"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const w of EXTRA_ITEMS.slice(0, count)) {
    const f = itemFields(w);
    out[f.description] = `\${${from}.${f.description}}`;
    out[f.qty] = `\${${from}.${f.qty}}`;
    out[f.amount] = `\${${from}.${f.amount}}`;
  }
  return out;
}

/** The slots past `count`, as the empty strings TERMS declares. */
function emptyItems(count: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const w of EXTRA_ITEMS.slice(count)) {
    const f = itemFields(w);
    out[f.description] = "";
    out[f.qty] = "";
    out[f.amount] = "";
  }
  return out;
}

/**
 * Two screens: who and what, then how it is paid.
 *
 * Split there because the first screen is the invoice and the second is the
 * terms. Somebody who wants no terms fills four fields, taps twice and is
 * done — the second screen already reads "one payment, no VAT", which is the
 * invoice a sentence would have produced anyway.
 *
 * Amounts are digits, not "250k". The number pad is already open on that field
 * and there is nothing to abbreviate; the sentence keeps the shorthand.
 *
 * The date is a picker since 26 September 2026 (see the DatePicker on the
 * form screens); the sentence still takes words like "the third week of
 * October" for anyone who means exactly that.
 *
 * Currency is deliberately absent. Payment confirmation rejects anything that
 * is not NGN, so a dropdown offering USD would carry an invoice all the way to
 * a payment that cannot be made.
 */
/**
 * What separates a quote from an invoice, which is almost nothing.
 *
 * The same four fields, the same terms, the same shape. Only the date means
 * something different — one is when money is due, the other is when the offer
 * stops standing — and the words on screen have to say so, because "Due" on a
 * quote is a promise nobody made.
 *
 * One factory rather than two files of near-identical JSON. They are published
 * as separate Flows because Meta needs a form per entry point, but a change to
 * the fields has to reach both or they drift, and drift here means a quote
 * that quietly collects something an invoice does not.
 */
type DocumentFlow = {
  key: "invoice" | "quote";
  /** Shown in Meta's list of Flows. */
  name: string;
  /** The first screen's title. */
  title: string;
  /** Ten characters or fewer, or it wraps. See the label test. */
  dateLabel: string;
  dateHelp: string;
};

/**
 * One extra item, on its own screen.
 *
 * Reached only by tapping "Add another item", so an invoice with one line
 * never shows it — which is most invoices. The back arrow is the remove: the
 * screen is popped and its fields go with it, and the screen somebody
 * taps Next on is the number of items the invoice has.
 *
 * Everything the document has collected so far rides along in `data` and is
 * handed on untouched. Only this screen's own three fields are read from the
 * form.
 */
/**
 * One extra item, on a screen of its own.
 *
 * `index` is its place among the extras, so 0 is item 2. It is reached from
 * the form that already has `index` extras on it, and it hands its item back
 * to the form that has `index + 1`.
 *
 * Nothing is pre-filled here, which is why there are no `init-values` and no
 * second copy of the amount under another name. This screen is only ever
 * opened to add an item that does not exist yet; editing one that does happens
 * in its boxes on the form.
 */
function itemScreen(index: number, o: DocumentFlow): Record<string, unknown> {
  const word = EXTRA_ITEMS[index]!;
  const f = itemFields(word);
  const held = { ...carriedPayload("data", "data"), ...itemPayload(index, "data") };

  return {
    id: itemScreenId(word),
    title: o.title,
    terminal: false,
    data: { ...carriedData("string"), ...itemData(index) },
    layout: {
      type: "SingleColumnLayout",
      children: [
        { type: "TextSubheading", text: `Item ${index + 2}` },
        {
          type: "Form",
          name: "item_form",
          children: [
            {
              type: "TextInput",
              name: f.description,
              label: "Item",
              "helper-text": "What this line is for.",
              required: true,
              "input-type": "text",
              "max-chars": 100,
            },
            {
              type: "TextInput",
              name: f.amount,
              label: "Amount",
              "helper-text": "Before VAT.",
              required: true,
              "input-type": "number",
              "max-chars": 12,
            },
            {
              type: "TextInput",
              name: f.qty,
              label: QTY_LABEL,
              "helper-text": QTY_HELP,
              required: false,
              "input-type": "number",
              "max-chars": QTY_CHARS,
            },
            {
              /*
               * A link rather than a second button, because a screen has one
               * Footer and that one is Save. A link is also not blocked by the
               * two required fields above, which is what lets somebody out of
               * a screen the Footer will not leave.
               */
              type: "EmbeddedLink",
              text: `Remove item ${index + 2}`,
              "on-click-action": {
                name: "navigate",
                next: { type: "screen", name: formScreenId(index + 1) },
                // Straight back to the form it came from, carrying only what
                // it arrived with. Nothing typed here was ever saved.
                payload: held,
              },
            },
            {
              type: "Footer",
              label: "Save item",
              "on-click-action": {
                name: "navigate",
                next: { type: "screen", name: formScreenId(index + 2) },
                payload: {
                  ...held,
                  [f.description]: `\${form.${f.description}}`,
                  [f.qty]: `\${form.${f.qty}}`,
                  [f.amount]: `\${form.${f.amount}}`,
                },
              },
            },
          ],
        },
      ],
    },
  };
}

/**
 * The first page for somebody who has billed before (2 November 2026): their
 * recent clients, to tap, with the email or number under each name. Next
 * goes straight to what it is for, carrying only the client's id; the name
 * and details are filled in from the database when the form comes back.
 * "Someone new" is the typed page as before.
 *
 * Two ways off one screen with no condition between them, because a
 * condition on a form value is what did not render on phones (the old Paid
 * by box). The link is not held up by the required list above it.
 */
function clientsScreen(o: DocumentFlow): Record<string, unknown> {
  return {
    id: CLIENTS_SCREEN,
    title: o.title,
    terminal: false,
    data: { ...carriedData("number"), clients: CHOICES_SCHEMA },
    layout: {
      type: "SingleColumnLayout",
      children: [
        { type: "TextSubheading", text: "Who is it for?" },
        {
          type: "Form",
          name: "clients_form",
          children: [
            {
              type: "RadioButtonsGroup",
              name: "client_id",
              label: "Your clients",
              required: true,
              "data-source": "${data.clients}",
            },
            {
              type: "EmbeddedLink",
              text: "Someone new",
              "on-click-action": {
                name: "navigate",
                // Its own copy of the blank page, not FRESH_WHO: Meta lets a
                // form open only on a screen nothing else leads to, and a new
                // account opens on FRESH_WHO (2 November 2026).
                next: { type: "screen", name: NEW_CLIENT_WHO },
                payload: { ...carriedPayload("data", "data"), client_id: "" },
              },
            },
            {
              type: "Footer",
              label: "Next",
              "on-click-action": {
                name: "navigate",
                next: { type: "screen", name: FRESH_WORK },
                payload: { ...carriedPayload("data", "data"), client_id: "${form.client_id}" },
              },
            },
          ],
        },
      ],
    },
  };
}

/**
 * The first page: who it is for.
 *
 * Name, email and WhatsApp number, and nothing else. Split from the items
 * because they are two different questions, and a page that asks both reads
 * as one long form to get through rather than two short ones.
 *
 * The number is the reason this page exists. An invoice with one goes to the
 * client on WhatsApp from Balans when it is sent (see client-whatsapp.ts), so
 * the client is not waiting on the freelancer to forward it.
 *
 * Everything else rides through in `data`, typed as WORK declares it, so a
 * draft reopened here still has its items when Next lands on the next page.
 */
function whoScreen(o: DocumentFlow, fresh = false, id?: string): Record<string, unknown> {
  return {
    id: id ?? (fresh ? FRESH_WHO : "WHO"),
    title: o.title,
    terminal: false,
    data: carriedData("number"),
    layout: {
      type: "SingleColumnLayout",
      children: [
        { type: "TextSubheading", text: "Who is it for?" },
        {
          type: "Form",
          name: "who_form",
          ...(fresh
            ? {}
            : {
                "init-values": {
                  client_name: "${data.client_name}",
                  client_email: "${data.client_email}",
                  client_phone: "${data.client_phone}",
                },
              }),
          children: [
            {
              type: "TextInput",
              name: "client_name",
              label: "Client",
              required: true,
              "input-type": "text",
              "max-chars": 80,
            },
            {
              type: "TextInput",
              name: "client_email",
              label: "Email",
              "helper-text": "Optional. They get a copy by email.",
              required: false,
              "input-type": "email",
              "max-chars": 120,
            },
            {
              type: "TextInput",
              name: "client_phone",
              label: "Phone",
              "helper-text": "${data.phone_help}",
              enabled: "${data.can_whatsapp_client}",
              required: false,
              // Text, not "phone": WhatsApp's own phone check refused
              // "+1 (431) 276-7051", the way an iPhone pastes a contact
              // (7 October 2026). The server reads any format.
              "input-type": "text",
              "max-chars": 20,
            },
            {
              type: "Footer",
              label: "Next",
              "on-click-action": {
                name: "navigate",
                next: { type: "screen", name: fresh ? FRESH_WORK : "WORK" },
                payload: carriedPayload("form", "data"),
              },
            },
          ],
        },
      ],
    },
  };
}

/**
 * The form, once per number of items on it.
 *
 * `items` counts the first, so it runs 1 to 5. `entry` is the copy a Flow
 * opens on, and it exists for one reason: its Amount is a number input, so the
 * number pad is what comes up on the field people type most. A form only ever
 * returns strings and Flow JSON has no cast, so every screen after that
 * declares a string and takes a text keyboard. Nothing navigates to the entry
 * copy \u2014 removing an item from the two-item form lands on WORK_ONE, which is
 * the same screen with a string in it.
 *
 * What is on this screen is decided here and nowhere else. No Switch decides
 * what to render, so `init-values` can name every box and be right, and the
 * payloads can read every box and be right.
 */
function formScreen(o: DocumentFlow, items: number, entry: boolean, fresh = false, id?: string): Record<string, unknown> {
  const extras = extrasOf(items);
  const mine = { ...carriedPayload("data", "form"), ...itemPayload(extras.length, "form") };

  /** The boxes for the items after the first, in the order they were added. */
  const itemBoxes = extras.flatMap((w, i) => {
    const f = itemFields(w);
    return [
      {
        type: "TextInput",
        name: f.description,
        label: `Item ${i + 2}`,
        required: false,
        "input-type": "text",
        "max-chars": 100,
      },
      {
        type: "TextInput",
        name: f.amount,
        label: "Amount",
        "helper-text": "Before VAT.",
        required: false,
        "input-type": "text",
        "max-chars": 12,
      },
      {
        type: "TextInput",
        name: f.qty,
        label: QTY_LABEL,
        required: false,
        "input-type": "text",
        "max-chars": QTY_CHARS,
      },
    ];
  });

  /*
   * Two links, and two is the ceiling.
   *
   * Probed against Meta on 23 September 2026: a screen may render at most two
   * EmbeddedLinks, and the count is per rendered screen rather than per Flow
   * \u2014 two links in each of four Switch branches publishes fine, three in one
   * branch does not. The error reports the total across every branch, which is
   * what made this look like a Flow-wide budget before. There is no `enabled`
   * property, so a link cannot be greyed out, and NavigationList is refused
   * outright at 7.1.
   *
   * So the form gets Add and one Remove. Remove takes the last item and sits
   * directly under that item's Amount, which is where somebody looking at a
   * line they did not want will look for it. Any other item is cleared by
   * emptying its boxes \u2014 what the helper text says, and what the reader
   * that builds the document acts on.
   */
  const links = [
    ...(items < 5
      ? [
          {
            type: "EmbeddedLink",
            text: "Add another item",
            "on-click-action": {
              name: "navigate",
              next: { type: "screen", name: itemScreenId(EXTRA_ITEMS[extras.length]!) },
              payload: mine,
            },
          },
        ]
      : []),
    ...(extras.length > 0
      ? [
          {
            type: "EmbeddedLink",
            text: `Remove item ${items}`,
            "on-click-action": {
              name: "navigate",
              next: { type: "screen", name: formScreenId(items - 1) },
              // One item shorter, so the last one is simply not sent. The
              // screen it lands on does not declare it, which is the whole
              // removal: no blanking, no flag, nothing to fall out of step.
              payload: {
                ...carriedPayload("data", "form"),
                ...itemPayload(extras.length - 1, "form"),
              },
            },
          },
        ]
      : []),
  ];

  return {
    id: id ?? (fresh ? FRESH_WORK : entry ? "WORK" : formScreenId(items)),
    title: o.title,
    terminal: false,
    data: { ...carriedData(entry ? "number" : "string"), ...itemData(extras.length) },
    layout: {
      type: "SingleColumnLayout",
      children: [
        {
          type: "TextSubheading",
          text: "What is it for?",
        },
        {
          type: "Form",
          name: "work_form",
          /*
           * Every name here is a box on this screen, and every box on this
           * screen is named here. That is the invariant the old form broke,
           * and definitions.test.ts now checks it on every screen.
           *
           * Starting values belong to the Form, not to each input: at 7.1
           * `init-value` on a TextInput is rejected outright.
           */
          ...(fresh
            ? {}
            : {
                "init-values": {
                  title: "${data.title}",
                  description: "${data.description}",
                  qty: "${data.qty}",
                  amount: "${data.amount}",
                  due_date: "${data.due_date}",
                  currency: "${data.currency}",
                  ...Object.fromEntries(
                    extras.flatMap((w) => {
                      const f = itemFields(w);
                      return [
                        [f.description, `\${data.${f.description}}`],
                        [f.qty, `\${data.${f.qty}}`],
                        [f.amount, `\${data.${f.amount}}`],
                      ];
                    }),
                  ),
                },
              }),
          children: [
            {
              // What the whole invoice is for, the headline on the PDF and the
              // page (9 October 2026). At the top: it heads the invoice.
              type: "TextInput",
              name: "title",
              label: "Title",
              "helper-text": "E.g. Website redesign, Phase 1.",
              required: false,
              "input-type": "text",
              "max-chars": 120,
            },
            {
              type: "TextInput",
              name: "description",
              // No helper text. "Item" over a box on a form called New
              // invoice does not need explaining, and the line sat between
              // the first item and its amount — a sentence of instruction
              // wedged into the middle of the thing being filled in. The
              // second item has never had one and reads better for it.
              label: "Item",
              required: true,
              "input-type": "text",
              "max-chars": 100,
            },
            {
              /*
               * What the invoice is priced in, and only for somebody who can
               * use it (International PRD section 5).
               *
               * Hidden for everyone else rather than absent, because the form
               * is one published definition — it cannot be built per user —
               * and `visible` bound to data is how one form serves both. A
               * free account never sees it; a Pro account gets the one way
               * there is to bill abroad from the form rather than by typing a
               * sentence.
               *
               * Directly above Amount, because the two are one decision. Put
               * anywhere else it reads as a setting rather than as part of
               * the price.
               */
              type: "Dropdown",
              name: "currency",
              /*
               * Required exactly when it is visible, never as a flat `true`.
               *
               * Left optional, WhatsApp writes "Optional" in the box itself,
               * which is the wrong thing to say about the unit somebody's
               * price is in — and it leaves the box legitimately blank, which
               * is how a $500 draft reopened for a typo becomes a ₦500 one.
               * A flat `true` is not the answer either: for a free account
               * the box is hidden, and a hidden required field is a form
               * nobody can submit.
               *
               * [Probe, 24 Sep 2026] `required` takes a data binding. The
               * validator accepts one, and the negative control is what makes
               * that mean something — junk is refused by name and the refusal
               * states the rule: "Property 'required' should be of type
               * 'boolean' or have dynamic data format of the form
               * ${screen.data.your_value} or ${data.your_value}."
               *
               * Bound to the same flag as `visible`, so the two cannot drift
               * into the broken combination.
               */
              label: "Currency",
              /*
               * Bound to `show_currency`, the flag `visible` uses. It was left
               * on `can_bill_abroad` when Free started seeing the box on 26
               * September, so for Free the box showed but was not required —
               * and WhatsApp wrote "Optional" in it. The two drifted apart,
               * which is the exact thing binding them to one flag was for.
               * The form opens on naira, so required costs nobody a tap.
               */
              required: "${data.show_currency}",
              /*
               * Shown to Free too, since 26 September 2026, with dollars and
               * pounds in the list but greyed out and a line under each
               * saying Pro turns them on. A feature nobody can see is one
               * nobody upgrades for. Which list arrives is decided by
               * `openedForPlan` in handle.ts; see `currencyOptions`.
               */
              visible: "${data.show_currency}",
              "data-source": "${data.currencies}",
            },
            {
              type: "TextInput",
              name: "amount",
              label: "Amount",
              // Not fixed text any more: "Naira, before VAT" is wrong above a
              // box somebody has just set to dollars. See `carriedData`.
              "helper-text": "${data.amount_help}",
              required: true,
              "input-type": entry ? "number" : "text",
              "max-chars": 12,
            },
            {
              // After the amount (2 November 2026): optional, and it changes
              // what Amount means, so it follows it.
              type: "TextInput",
              name: "qty",
              label: QTY_LABEL,
              "helper-text": QTY_HELP,
              required: false,
              // The number pad on WORK, for the same reason as Amount below.
              "input-type": entry ? "number" : "text",
              "max-chars": QTY_CHARS,
            },
            ...itemBoxes,
            ...(items === 5
              ? [
                  {
                    type: "TextCaption",
                    text: "Five items is the most this form takes. Send a sentence for a longer invoice.",
                  },
                ]
              : []),
            ...links,
            {
              /*
               * A calendar, not words.
               *
               * The box used to take "Friday" or "in two weeks" and send it
               * through the same reader as a sentence, which worked and which
               * nobody could see working until the draft came back. A picker
               * shows the day being chosen, cannot be misspelt, and cannot go
               * behind today. The sentence still takes words.
               *
               * The value comes back as YYYY-MM-DD, and `handleInvoiceForm`
               * reads that before trying it as words.
               */
              type: "DatePicker",
              name: "due_date",
              label: o.dateLabel,
              "helper-text": o.dateHelp,
              required: false,
              "min-date": "${data.today}",
            },
            {
              type: "Footer",
              label: "Next",
              "on-click-action": {
                /*
                 * To our server, which answers with PAYMENT and whether to show
                 * "Paid by" (2 November 2026). Only for another currency, and
                 * a condition on the phone could not say so: a box whose
                 * showing depended on the currency chosen did not render. One
                 * switched on by the server's data does, like Currency itself.
                 */
                name: "data_exchange",
                // PAYMENT and TERMS hold all five slots whichever way somebody got there,
                // so the ones this screen does not have go as the empty
                // strings it declares.
                payload: { ...mine, ...emptyItems(extras.length) },
              },
            },
          ],
        },
      ],
    },
  };
}

/** What the last two screens hold: everything typed so far, and the terms. */
function termsData(): Record<string, unknown> {
  return {
    pay_by: { type: "string", __example__: "link" },
    // Set by the server when the amount screen checks in (see paymentScreen).
    show_pay_by: { type: "boolean", __example__: false },
    pay_bys: PAY_BY_SCHEMA,
    // Nigeria's 7.5% VAT, hidden for somebody billing from abroad (3 November 2026).
    show_vat: { type: "boolean", __example__: true },
    // "My own details", typed under the option (2 November 2026).
    own_details: { type: "string", __example__: "" },
    own_help: { type: "string", __example__: "How your client should pay you. Saved for next time." },
    // No bank account yet: a link to add one in a page (2 November 2026).
    show_add_bank: { type: "boolean", __example__: false },
    add_bank_url: { type: "string", __example__: "https://balans.ng/bank/abc" },
    client_id: { type: "string", __example__: "" },
    client_name: { type: "string", __example__: "Daniel Uwak" },
    client_email: { type: "string", __example__: "" },
    client_phone: { type: "string", __example__: "" },
    description: { type: "string", __example__: "Website design" },
    // A string for the reason `amount` below is one.
    qty: { type: "string", __example__: "" },
    // A string, and not a mistake.
    //
    // WORK declares this a number, because it initialises a
    // `input-type: "number"` field and Meta checks the declared type
    // against the input it fills. But the value that comes back out of
    // that same field — ${form.amount} in WORK's Footer payload — is a
    // string, so this screen receives a string.
    //
    // Declaring it a number here passes the publish validator and then
    // fails on a real phone, at the moment somebody taps Next:
    //
    //   Data Validation Error
    //   [key=data.amount] in object should be of type <number>, but got
    //   <string>.
    //
    // Nothing in the JSON connects those two declarations, which is why
    // definitions.test.ts now checks this specific direction.
    amount: { type: "string", __example__: "250000" },
    due_date: { type: "string", __example__: "" },
    plan: { type: "string", __example__: "one" },
    notes: { type: "string", __example__: "" },
    deposit: { type: "string", __example__: "" },
    deposit_help: { type: "string", __example__: "An amount like 100000, or a percent like 30%." },
    title: { type: "string", __example__: "" },
    // "true" or "false": a choice on PAYMENT since 2 November 2026, not a tick box.
  vat: { type: "string", __example__: "false" },
    designs: CURRENCIES_SCHEMA,
    design: { type: "string", __example__: "classic" },
    today: { type: "string", __example__: "2026-09-26" },
    /*
     * A string for the same reason `amount` is one: it arrives out of a
     * Dropdown on WORK as `${form.currency}`, and what a form returns is
     * a string. Empty when nobody chose — either the box was hidden,
     * which it is for everyone but Pro, or it was shown and left alone.
     * Both mean naira.
     */
    currency: { type: "string", __example__: "" },
    // Never shown on this screen and never edited here; TERMS only has
    // to declare them because it is the screen that hands everything on.
    can_bill_abroad: { type: "boolean", __example__: false },
    show_currency: { type: "boolean", __example__: false },
    currencies: CURRENCIES_SCHEMA,
    amount_help: { type: "string", __example__: "Before VAT." },
    can_whatsapp_client: { type: "boolean", __example__: false },
    phone_help: { type: "string", __example__: "WhatsApp delivery comes with Pro." },
    // Strings, like everywhere. TERMS initialises none of them, so it
    // carries no starting numbers either. See itemData.
    ...itemData(EXTRA_ITEMS.length),
  };
}

/** Every key of `termsData`, handed on as it arrived. */
const passData = (): Record<string, string> =>
  Object.fromEntries(Object.keys(termsData()).map((k) => [k, `\${data.${k}}`]));

export const PAYMENT_SCREEN = "PAYMENT";

/** Every key PAYMENT and TERMS declare: what the server hands PAYMENT. */
export const termsKeys = (): string[] => Object.keys(termsData());

/*
 * The gold icons beside each "Paid by" choice (2 November 2026): a card, a
 * wallet, a bank, made in Google Flow like the rest. 96px, a few kilobytes
 * each, because they travel inside the form's data. Missing files mean no
 * icon, never a broken form.
 */
const PAY_ICONS: Record<string, string | null> = Object.fromEntries(
  (["link", "own", "bank"] as const).map((id) => {
    try {
      return [id, readFileSync(new URL(`../../../assets/brand/icons/pay-${id}.png`, import.meta.url)).toString("base64")];
    } catch {
      return [id, null];
    }
  }),
);
const ALT: Record<string, string> = { link: "Card", own: "Wallet", bank: "Bank" };
const withIcon = (o: CurrencyOption & { id: string }): PayByOption =>
  PAY_ICONS[o.id] ? { ...o, image: PAY_ICONS[o.id]!, "alt-text": ALT[o.id]! } : o;

export type PayByOption = CurrencyOption & { image?: string; "alt-text"?: string };

/** The "Paid by" choices for a non-naira invoice: a Balans link, their own details, or their bank. */
export function payByOptions(x: { bank: string | null; details: string | null; naira?: boolean }): PayByOption[] {
  const first = (x.details ?? "").split("\n")[0]!.trim();
  return [
    // Not for naira (2 November 2026): a naira invoice is paid to them directly.
    ...(x.naira ? [] : [{ id: "link", title: "Balans payment link", description: "Your client pays by card. Verify once." }]),
    // Always offered (2 November 2026): without one, the link under the list adds it.
    { id: "bank", title: "My bank account", description: x.bank ?? "Add it with the link below" },
    // Last, so the box it opens sits at the foot of the list.
    {
      id: "own",
      title: "My own details",
      description: first ? (first.length > 60 ? `${first.slice(0, 59)}…` : first) : "Type them below",
    },
  ].map(withIcon);
}

/**
 * How the client pays, on a screen of its own (2 November 2026): one choice,
 * as a list with a line under each option, before the last details. It was a
 * dropdown among VAT, notes and design, and easy to pass over.
 *
 * The custom deposit box is here, under the list, appearing when "Custom
 * deposit" is picked: a condition on a box on this same screen, the kind that
 * works on phones. One on a value chosen a screen earlier is what did not.
 */
function paymentScreen(): Record<string, unknown> {
  return {
    id: PAYMENT_SCREEN,
    title: "How it is paid",
    terminal: false,
    data: termsData(),
    layout: {
      type: "SingleColumnLayout",
      children: [
        { type: "TextSubheading", text: "How will they pay?" },
        {
          type: "Form",
          name: "payment_form",
          "init-values": { pay_by: "${data.pay_by}", plan: "${data.plan}", vat: "${data.vat}" },
          children: [
            {
              /*
               * How a non-naira invoice reaches them, shown only when the
               * server says so (2 November 2026): bound to data, like the
               * Currency box, which is the kind of showing that works on a
               * phone. Required exactly when it shows.
               */
              // A list, like the payment choices under it (2 November 2026).
              type: "RadioButtonsGroup",
              name: "pay_by",
              label: "Paid by",
              required: "${data.show_pay_by}",
              visible: "${data.show_pay_by}",
              "data-source": "${data.pay_bys}",
            },
            /*
             * Their own details, typed right under the choice (2 November
             * 2026), rather than asked for in the chat after the form. A
             * condition on a choice on this same screen, like the deposit
             * box below; never named in init-values (see EXTRA_ITEMS).
             */
            {
              type: "If",
              condition: "${form.pay_by} == 'own'",
              then: [
                {
                  type: "TextArea",
                  name: "own_details",
                  label: "Details",
                  "helper-text": "${data.own_help}",
                  required: false,
                  "max-length": 600,
                },
              ],
            },
            {
              /*
               * For "My bank account" without one (2 November 2026). A list
               * option cannot open a page; a link can, and the server shows
               * it only to somebody with no bank account. The page is theirs
               * (a token in the address), and they come back and pick it.
               */
              type: "EmbeddedLink",
              text: "Add your bank account",
              visible: "${data.show_add_bank}",
              "on-click-action": { name: "open_url", url: "${data.add_bank_url}" },
            },
            {
              type: "RadioButtonsGroup",
              name: "plan",
              label: "Payment",
              required: true,
              "data-source": PLANS.map((p) => ({ id: p.id, title: p.title, description: p.description })),
            },
            /*
             * The deposit for "Custom deposit", as an amount or a percent,
             * on the screen only once that is the choice (13 October 2026).
             *
             * Named nowhere in `init-values`, because a field inside an
             * `If` that is not showing is not on the screen, and naming
             * one there is what broke this form before (see EXTRA_ITEMS).
             * So it opens empty, and an empty box on a draft that already
             * has a custom deposit keeps that deposit (handleInvoiceForm);
             * the helper says what it is now.
             */
            {
              type: "If",
              condition: "${form.plan} == 'deposit_custom'",
              then: [
                {
                  type: "TextInput",
                  name: "deposit",
                  label: "Deposit",
                  "helper-text": "${data.deposit_help}",
                  required: false,
                  "input-type": "text",
                  "max-chars": 14,
                },
              ],
            },
            // With the plan since 2 November 2026: both are about what the
            // client pays. It was on the last screen with notes and design.
            {
              // A choice rather than a tick box (2 November 2026): the box was
              // easy to scroll past, and VAT is a decision about the amount.
              type: "RadioButtonsGroup",
              name: "vat",
              label: "VAT",
              // Shown by the server: not abroad, where 7.5% is the wrong rate.
              visible: "${data.show_vat}",
              required: "${data.show_vat}",
              "data-source": [
                { id: "false", title: "No VAT" },
                { id: "true", title: "Add 7.5% VAT", description: "Added on top of the amount" },
              ],
            },
            {
              type: "Footer",
              label: "Next",
              "on-click-action": {
                name: "navigate",
                next: { type: "screen", name: "TERMS" },
                payload: { ...passData(), pay_by: "${form.pay_by}", own_details: "${form.own_details}", plan: "${form.plan}", deposit: "${form.deposit}", vat: "${form.vat}" },
              },
            },
          ],
        },
      ],
    },
  };
}

/**
 * Where each screen can go, which Meta needs once a form talks to the server:
 * every `navigate` target, and PAYMENT for the screens that ask the server.
 */
function routingOf(screens: { id: string; layout?: unknown }[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const walk = (n: unknown, into: Set<string>): void => {
    if (Array.isArray(n)) return n.forEach((x) => walk(x, into));
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    if (o.name === "navigate" && (o.next as { name?: string } | undefined)?.name) into.add(String((o.next as { name: string }).name));
    if (o.name === "data_exchange") into.add(PAYMENT_SCREEN);
    Object.values(o).forEach((x) => walk(x, into));
  };
  for (const sc of screens) {
    const to = new Set<string>();
    walk(sc.layout, to);
    to.delete(sc.id);
    out[sc.id] = [...to];
  }
  /*
   * Forward routes only: Meta refuses one that undoes another ("Backward
   * route [ITEM_TWO->WORK_ONE] … Only forward routes can be specified"). A
   * "Remove item" link goes back to the form it came from, so of a pair, the
   * one from the later screen is left out.
   */
  const at = new Map(screens.map((sc, i) => [sc.id, i]));
  for (const [from, tos] of Object.entries(out)) {
    out[from] = tos.filter((to) => !(out[to]?.includes(from) && (at.get(from) ?? 0) > (at.get(to) ?? 0)));
  }
  return out;
}

function documentFlow(o: DocumentFlow): FlowDefinition {
  const screens = documentScreens(o);
  return {
    key: o.key,
    name: o.name,
    categories: ["OTHER"],
    // The amount screen asks the server whether to show "Paid by" (2 November 2026).
    endpoint: true,
    json: {
      version: VERSION,
      data_api_version: "3.0",
      routing_model: routingOf(screens as { id: string; layout?: unknown }[]),
      screens,
    },
  };
}

function documentScreens(o: DocumentFlow): Record<string, unknown>[] {
  return [
      whoScreen(o),
      formScreen(o, 1, true),
      whoScreen(o, true),
      formScreen(o, 1, true, true),
      clientsScreen(o),
      whoScreen(o, true, NEW_CLIENT_WHO),
      ...TOTALS.map((_, i) => formScreen(o, i + 1, false)),
      // Where a draft with two to five items opens (2 November 2026).
      ...TOTALS.slice(1).map((_, i) => formScreen(o, i + 2, false, false, editScreenId(i + 2))),
      ...EXTRA_ITEMS.map((_, index) => itemScreen(index, o)),
      paymentScreen(),
      {
        id: "TERMS",
        title: "Last details",
        terminal: true,
        success: true,
        data: termsData(),
        layout: {
          type: "SingleColumnLayout",
          children: [
            {
              type: "Form",
              name: "terms_form",
              "init-values": {
                notes: "${data.notes}",
                design: "${data.design}",
              },
              children: [
                {
                  type: "TextArea",
                  name: "notes",
                  label: "Notes",
                  "helper-text": "Optional. Printed at the bottom of the invoice.",
                  required: false,
                  "max-length": 500,
                },
                /*
                 * The design, chosen here as well as on the designs page
                 * (13 October 2026): plenty of people never find that page,
                 * and the form is where they are already deciding how the
                 * invoice looks. It is their saved design, so it sticks.
                 */
                {
                  type: "Dropdown",
                  name: "design",
                  label: "Design",
                  required: false,
                  "data-source": "${data.designs}",
                },
                {
                  type: "TextCaption",
                  text: "Your design stays for the invoices after this one.",
                },
                /*
                 * Every design, full size, in WhatsApp's own browser over the
                 * form (13 October 2026). A Flow cannot hold a web page, and
                 * its links are fixed text, so this is the same page for
                 * everybody: it shows, and the choice is made back here.
                 */
                {
                  type: "EmbeddedLink",
                  text: "See every design",
                  "on-click-action": { name: "open_url", url: `${env.PUBLIC_BASE_URL.replace(/[/]$/, "")}/designs/all` },
                },
                {
                  type: "Footer",
                  label: "See the draft",
                  "on-click-action": {
                    name: "complete",
                    payload: {
                      client_id: "${data.client_id}",
                      client_name: "${data.client_name}",
                      client_email: "${data.client_email}",
                      client_phone: "${data.client_phone}",
                      description: "${data.description}",
                      qty: "${data.qty}",
                      amount: "${data.amount}",
                      ...itemPayload(EXTRA_ITEMS.length, "data"),
                      due_date: "${data.due_date}",
                      // Chosen three screens back, and the only thing on the
                      // submission that says this is not a naira invoice.
                      currency: "${data.currency}",
                      // Chosen on PAYMENT, the screen before.
                      pay_by: "${data.pay_by}",
                      own_details: "${data.own_details}",
                      plan: "${data.plan}",
                      deposit: "${data.deposit}",
                      design: "${form.design}",
                      // Chosen on PAYMENT, with the plan.
                      vat: "${data.vat}",
                      notes: "${form.notes}",
                      title: "${data.title}",
                    },
                  },
                },
              ],
            },
          ],
        },
      },
  ];
}

const invoice = documentFlow({
  key: "invoice",
  name: "Balans invoice",
  title: "New invoice",
  dateLabel: "Due",
  dateHelp: "The day they should pay by. With a deposit, the day the rest is due.",
});

const quote = documentFlow({
  key: "quote",
  name: "Balans quote",
  title: "New quote",
  // "Valid until" is eleven characters and wraps. "Valid to" says the same
  // thing in eight, and the helper carries the rest.
  dateLabel: "Valid to",
  dateHelp: "The last day the price stands.",
});

/**
 * A payment request: one screen, three fields.
 *
 * Not the factory above, because a request is genuinely a different shape
 * rather than the same one with different words. F8 calls it "a lightweight
 * payable with no PDF" — there is no due date to set, no VAT to add and no
 * payment plan to choose, because there is no document for any of it to
 * print on. Giving it a second screen would be inventing terms for something
 * whose whole point is not having any.
 *
 * The email is here and optional for the same reason it is on an invoice: a
 * link in a chat is easy to lose, and a copy in an inbox is not.
 */
const request: FlowDefinition = {
  key: "request",
  name: "Balans payment request",
  categories: ["OTHER"],
  json: {
    version: VERSION,
    screens: [
      {
        id: "WORK",
        title: "Request a payment",
        terminal: true,
        success: true,
        /*
         * Only the two things decided by who opens it. The request form has
         * always opened blank, so the starting values it once declared were
         * never handed over; a screen given some of its keys and not others
         * dies, so it now declares exactly what it is given.
         */
        data: {
          can_whatsapp_client: { type: "boolean", __example__: false },
          phone_help: { type: "string", __example__: "WhatsApp delivery comes with Pro." },
        },
        layout: {
          type: "SingleColumnLayout",
          children: [
            {
              type: "TextSubheading",
              text: "Who owes it, and what for.",
            },
            {
              type: "Form",
              name: "request_form",
              children: [
                {
                  type: "TextInput",
                  name: "client_name",
                  label: "Client",
                  required: true,
                  "input-type": "text",
                  "max-chars": 80,
                },
                {
                  type: "TextInput",
                  name: "client_email",
                  label: "Email",
                  "helper-text": "Optional. They get the link by email too.",
                  required: false,
                  "input-type": "email",
                  "max-chars": 120,
                },
                {
                  type: "TextInput",
                  name: "client_phone",
                  label: "Phone",
                  "helper-text": "${data.phone_help}",
                  enabled: "${data.can_whatsapp_client}",
                  required: false,
                  "input-type": "text",
                  "max-chars": 20,
                },
                {
                  type: "TextInput",
                  name: "description",
                  label: "Item",
                  "helper-text": "What the money is for. This is the line they read.",
                  required: true,
                  "input-type": "text",
                  "max-chars": 100,
                },
                {
                  type: "TextInput",
                  name: "amount",
                  label: "Amount",
                  "helper-text": "Naira. Digits only.",
                  required: true,
                  "input-type": "number",
                  "max-chars": 12,
                },
                {
                  type: "Footer",
                  label: "See the draft",
                  "on-click-action": {
                    name: "complete",
                    payload: {
                      client_name: "${form.client_name}",
                      client_email: "${form.client_email}",
                      client_phone: "${form.client_phone}",
                      description: "${form.description}",
                      amount: "${form.amount}",
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  },
};

/**
 * Agreeing to the terms, without leaving the chat to do it.
 *
 * It used to be two URLs and a button. Nobody opens a link to a legal page on
 * their phone in the middle of signing up, so in practice people agreed to
 * something they had not seen \u2014 which is exactly the situation consent is
 * supposed to avoid.
 *
 * So the screen says, in plain words, the five things that actually affect
 * somebody: we are not a bank, the money is theirs, what it costs, that they
 * can stop, and what we do with their data. The full documents are one tap
 * away for anyone who wants them.
 *
 * The summary is a summary and the documents are the agreement, which is why
 * the text is not duplicated here: a second copy of a legal document is a
 * copy that will eventually disagree with the first, and then somebody has
 * agreed to words nobody can produce. The site stays the only source.
 */
const consent: FlowDefinition = {
  key: "consent",
  name: "Balans terms",
  categories: ["SIGN_UP"],
  json: {
    version: VERSION,
    screens: [
      {
        id: "TERMS",
        title: "Before you finish",
        terminal: true,
        success: true,
        data: {},
        layout: {
          type: "SingleColumnLayout",
          children: [
            {
              type: "TextSubheading",
              text: "What you are agreeing to",
            },
            {
              type: "TextBody",
              text: "Balans is not a bank and never holds your money. Payments settle straight to your own bank account.",
            },
            {
              type: "TextBody",
              // From the config, so the screen somebody agrees to cannot
              // disagree with the limit that is actually enforced.
              text: `Your first ${defaults.plans.free.trialDocuments} documents are free, with every feature. After that, Pro is ${formatNaira(defaults.plans.pro.priceKobo)} a month or ${formatNaira(defaults.plans.pro.yearPriceKobo)} a year for unlimited documents. Balans takes no fee on naira payments; a card payment from abroad carries a flat ${formatNaira(defaults.international.balansFeeKobo)}. Nothing renews by itself \u2014 your invoices and records stay where they are.`,
            },
            {
              type: "TextBody",
              text: "We keep what you send us to make your invoices and to meet Nigerian record-keeping law. We never sell it.",
            },
            {
              type: "EmbeddedLink",
              text: "Read the full Terms of use",
              "on-click-action": { name: "open_url", url: `${site}/terms` },
            },
            {
              type: "EmbeddedLink",
              text: "Read the Privacy Notice",
              "on-click-action": { name: "open_url", url: `${site}/privacy` },
            },
            {
              type: "Form",
              name: "consent_form",
              children: [
                {
                  type: "OptIn",
                  name: "agreed",
                  label: "I agree to the Terms and the Privacy Notice",
                  required: true,
                },
                {
                  type: "Footer",
                  label: "Agree and finish",
                  "on-click-action": {
                    name: "complete",
                    payload: { agreed: "${form.agreed}" },
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  },
};

export const FLOWS: readonly FlowDefinition[] = [
  onboarding,
  payoutChange,
  businessDetails,
  invoice,
  quote,
  request,
  consent,
];

export const flowByKey = (key: string): FlowDefinition | undefined =>
  FLOWS.find((f) => f.key === key);
