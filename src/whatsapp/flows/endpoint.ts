/**
 * The Flow endpoint: where a form asks this server something before it closes.
 *
 * Since 26 September 2026 it answered one question: whose account is this?
 * "Check account" asks here, a number the bank does not know is said under
 * the Account box with everything still filled in, and one it does know comes
 * back with the name on it.
 *
 * Since 27 September it finishes the job too. The chat used to take over when
 * the form closed — a code emailed and a message saying so, a typed code, the
 * terms as a second form, then the card — four billable messages from October
 * and a typed code people got lost on. Now the form sends the code, checks it
 * on its own screen, records the terms and ends on a screen saying it worked.
 * Changing the bank later goes the same way. See `actions.ts` for what each
 * step actually does; this file only decides which step it is.
 *
 * Meta encrypts every request (RSA-OAEP over an AES-128-GCM key) and expects
 * the answer encrypted with the same key and the IV flipped. The private key
 * is ours, made once by `npm run flows -- --endpoint-key` and kept in the
 * `config` table encrypted under ENCRYPTION_KEY, so neither the repo nor a
 * copy of the database alone is enough to read a request.
 */

import { noteSetupStep } from "../../conversation/setup-steps.ts";
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  generateKeyPairSync,
  privateDecrypt,
  type KeyObject,
} from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { env } from "../../config.ts";
import { db } from "../../db/pool.ts";
import { decrypt, encrypt } from "../../lib/crypto.ts";
import { findBank, checkAccount } from "../../payments/bank-directory.ts";
import { loadConversation, saveConversation, upsertUser } from "../../conversation/store.ts";
import { MFB_CHOICE } from "./banks.ts";
import { PAY_METHODS } from "./pay-methods.ts";
import * as actions from "./actions.ts";
import { recordSource } from "../../conversation/source.ts";
import { setUpdates } from "../../broadcast/announce.ts";
import { recordTransferConsent, TERMS_WORDING } from "../../legal/consent.ts";
import { PAYMENT_SCREEN, payByOptions, termsKeys } from "./definitions.ts";
import { issueIdentityToken } from "../../identity/verify.ts";

const KEY_CONFIG = "flow_endpoint.private_key";

/* -------------------------------------------------------------------------- */
/* Keys                                                                       */
/* -------------------------------------------------------------------------- */

let cached: KeyObject | null = null;

/** The private key, or null when none has been made yet. */
export async function endpointKey(): Promise<KeyObject | null> {
  if (cached) return cached;
  const { rows } = await db().query<{ value: string }>(
    `SELECT value_json #>> '{}' AS value FROM config WHERE key = $1`,
    [KEY_CONFIG],
  );
  const stored = rows[0]?.value;
  if (!stored) return null;
  cached = createPrivateKey(decrypt(Buffer.from(stored, "base64")));
  return cached;
}

/**
 * A new key pair: the private half stored, the public half returned for Meta.
 *
 * Replacing the key breaks every form open at that moment until Meta has the
 * new public half, which the caller uploads straight after.
 */
export async function makeEndpointKey(): Promise<string> {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  await db().query(
    `INSERT INTO config (key, value_json, updated_by) VALUES ($1, to_jsonb($2::text), 'flows:endpoint-key')
       ON CONFLICT (key) DO UPDATE
       SET value_json = EXCLUDED.value_json, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [KEY_CONFIG, encrypt(privateKey).toString("base64")],
  );
  cached = null;
  return publicKey;
}

/* -------------------------------------------------------------------------- */
/* The envelope                                                               */
/* -------------------------------------------------------------------------- */

export type Envelope = {
  encrypted_flow_data: string;
  encrypted_aes_key: string;
  initial_vector: string;
};

export type FlowRequest = {
  version?: string;
  action: string;
  screen?: string;
  flow_token?: string;
  data?: Record<string, unknown>;
};

export type Opened = { request: FlowRequest; aesKey: Buffer; iv: Buffer };

const TAG = 16;

/** Throws when it cannot be read, which the route answers with 421. */
export function openEnvelope(body: Envelope, key: KeyObject): Opened {
  const aesKey = privateDecrypt(
    { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(body.encrypted_aes_key, "base64"),
  );
  const iv = Buffer.from(body.initial_vector, "base64");
  const data = Buffer.from(body.encrypted_flow_data, "base64");
  const d = createDecipheriv("aes-128-gcm", aesKey, iv);
  d.setAuthTag(data.subarray(data.length - TAG));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - TAG)), d.final()]).toString("utf8");
  return { request: JSON.parse(plain) as FlowRequest, aesKey, iv };
}

/** The answer, under the request's key with every bit of the IV flipped. */
export function sealResponse(response: unknown, aesKey: Buffer, iv: Buffer): string {
  const flipped = Buffer.from(iv.map((b) => ~b & 0xff));
  const c = createCipheriv("aes-128-gcm", aesKey, flipped);
  return Buffer.concat([c.update(JSON.stringify(response), "utf8"), c.final(), c.getAuthTag()]).toString("base64");
}

/* -------------------------------------------------------------------------- */
/* What it answers                                                            */
/* -------------------------------------------------------------------------- */

/** What a PAYOUT screen sends when Check account is tapped. */
type PayoutAsk = {
  business_name?: string;
  email?: string;
  current_line?: string;
  /** "2" from the setup form that finishes itself; absent from the older one. */
  form_version?: string;
  bank?: string;
  mfb_bank?: string;
  account_number?: string;
};

export type Checked = (n: string, bank: { code: string; name: string }) => Promise<
  { ok: true; accountName: string } | { ok: false; why: "no_such_account" | "unreachable" }
>;

const liveCheck: Checked = async (n, bank) => {
  const r = await checkAccount(n, bank as Parameters<typeof checkAccount>[1]);
  if (r.ok) return { ok: true, accountName: r.account.accountName };
  return { ok: false, why: r.reason === "invalid_details" ? "no_such_account" : "unreachable" };
};

export const ACCOUNT_ERRORS = {
  length: "Account numbers are 10 digits.",
  noMfb: "Pick your microfinance bank in the MFB list above.",
  noBank: "Pick your bank again from the list above.",
  noSuchAccount: "This number is not an account at that bank. Check the number and the bank.",
  unreachable: "The bank did not answer just now. Tap Check account again in a minute.",
} as const;

export const FORM_ERRORS = {
  notConfirmed: "Tick the box to say these details are correct.",
  notAgreed: "Tick the box to agree to the terms.",
  noAccount: "Go back and tap Check account again.",
  codeLength: "The code is 6 digits.",
  noName: "Enter the name your clients will see.",
  badEmail: "That does not look like an email address.",
} as const;

type Remembered = { bankCode: string; bankName: string; accountNumber: string; accountName: string };

/** Everything the endpoint can reach, so each branch is testable without a bank or a mailbox. */
export type Deps = {
  find?: (query: string) => Promise<{ code: string; name: string } | null>;
  check?: Checked;
  remember?: (userId: string, account: Remembered) => Promise<void>;
  recall?: (userId: string) => Promise<Remembered | null>;
  actions?: Partial<typeof actions>;
  /** The user with this WhatsApp number, made if there is none yet. */
  userByPhone?: (waPhone: string) => Promise<{ id: string }>;
  log?: FastifyBaseLogger;
};

/** A logger that says nothing, for tests that pass none. */
const quiet = { info() {}, warn() {}, error() {} } as unknown as FastifyBaseLogger;

/** kemi@studio.ng -> k***@studio.ng. Enough to recognise, not enough to harvest. */
export function maskEmail(email: string): string {
  const [name, domain] = email.split("@");
  if (!name || !domain) return email;
  return `${name[0]}${"*".repeat(Math.max(1, Math.min(3, name.length - 1)))}@${domain}`;
}


/**
 * Whether a box was ticked.
 *
 * An OptIn reaches a `complete` payload as the string "true", but reaches this
 * endpoint as the boolean `true`. Checking only for the string read every
 * ticked box as unticked, answered with the same screen and an error an OptIn
 * does not display — so on 27 September "Continue" sat there, disabled, and
 * nothing happened. Either spelling counts.
 */
export const ticked = (v: unknown): boolean => v === true || v === "true";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Which setup form this is, from what it sends.
 *
 *   v3  business, email code, bank, confirm. Current. Every step says "3".
 *   v2  business, bank, confirm, email code. Live for a few hours on 27
 *       September; says "2" on its PAYOUT step.
 *   v1  business, bank, then the chat did the rest. Says nothing.
 *
 * Older ones can still be open on somebody's phone, and Meta refuses an
 * answer whose keys do not match what that phone's screen declares, so each
 * gets the answer it was built for.
 */
type Version = "v1" | "v2" | "v3";
const versionOf = (d: Record<string, unknown>): Version =>
  d.form_version === "3" ? "v3" : d.form_version === "2" ? "v2" : "v1";

/**
 * One request in, one answer out, before encryption.
 *
 * Two forms ask this server anything: setup, and changing the bank later.
 * They share their steps — which bank, whose account, prove it is you — and
 * are told apart by the token, which can be trusted: the route has already
 * checked Meta's signature.
 */
export async function answer(req: FlowRequest, deps: Deps = {}): Promise<Record<string, unknown>> {
  if (req.action === "ping") return { data: { status: "active" } };

  // A client-side error report. Nothing to show; say it was heard.
  if (req.data && "error" in req.data) {
    deps.log?.warn({ error: req.data.error, message: req.data.error_message }, "flow reported an error");
    return { data: { acknowledged: true } };
  }

  const [key, who, phone] = (req.flow_token ?? "").split(":");

  /*
   * The invoice and quote forms, between the amount and how it is paid
   * (2 November 2026): "Paid by" only for a currency other than naira.
   */
  if ((key === "invoice" || key === "quote") && req.action === "data_exchange" && who) {
    return paymentStep(who, (req.data ?? {}) as Record<string, unknown>, deps);
  }
  const known = key === "onboarding" || key === "payout_change";
  /*
   * `onboarding:wa:<number>` is the setup form sent to the waitlist, to
   * people who are not users yet (jobs/broadcast.ts). They become one here,
   * on their first tap, by the same upsert a first message would do. Only
   * for setup: every other form belongs to somebody who already exists.
   */
  let userId = who;
  if (key === "onboarding" && who === "wa" && phone && /^\d{10,15}$/.test(phone)) {
    userId = (await (deps.userByPhone ?? upsertUser)(phone)).id;
    // The launch message went to the waitlist: that is where they came from.
    if (!deps.userByPhone) await recordSource(userId, { source: "waitlist", detail: null, adId: null });
  }
  if (req.action !== "data_exchange" || !known || !userId) {
    deps.log?.warn({ action: req.action, screen: req.screen, key }, "flow endpoint asked something it does not answer");
    return { data: { acknowledged: true } };
  }

  const log = deps.log ?? quiet;
  const act = { ...actions, ...deps.actions };
  const recall = deps.recall ?? recallChecked;
  const data = (req.data ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof data[k] === "string" ? (data[k] as string) : "");
  const setup = key === "onboarding";
  const version = versionOf(data);
  // Each setup screen as it is submitted (conversation/setup-steps.ts).
  if (setup && req.screen && !deps.actions) await noteSetupStep(userId, req.screen.toLowerCase());

  /* -- Setup, first screen, since 31 October 2026: the business alone ---- */
  if (setup && req.screen === "BUSINESS" && data.form_version === "4") {
    const businessName = str("business_name").trim().slice(0, 80);
    await act.startSetupNameOnly(userId, businessName, log);
    if (await act.isAbroad(userId)) return { screen: "ABROAD", data: { error_messages: {} } };
    return { screen: "PAYOUT", data: { error_messages: {} } };
  }

  /* -- Setup, first screen, before: the business and the address --------- */
  if (setup && req.screen === "BUSINESS") {
    const businessName = str("business_name").trim();
    const email = str("email").trim().toLowerCase();
    // BUSINESS declares no data (the form opens on it with none), so a
    // problem here is said on the next screen rather than this one.
    if (!businessName) return codeScreen({ email, masked: maskEmail(email) }, FORM_ERRORS.noName);
    if (!EMAIL.test(email) || email.length > 254) {
      return codeScreen({ email, masked: email || "no address" }, FORM_ERRORS.badEmail);
    }
    const started = await act.startSetup(userId, { businessName, email }, log);
    return codeScreen({ email, masked: maskEmail(email) }, started.ok ? null : started.message);
  }

  /* -- The code from the email ------------------------------------------- */
  if (req.screen === "CODE") {
    const email = str("email").trim().toLowerCase();
    const shown = { email, masked: maskEmail(email) };

    if (str("resend") === "1") {
      const again = setup ? await act.resendOnboardingCode(userId, email, log) : await act.sendChangeCode(userId, log);
      return codeScreen(shown, again.ok ? null : again.message, again.ok ? "A new code is on its way." : null);
    }

    const code = str("code").replace(/\D/g, "");
    if (code.length !== 6) return codeScreen(shown, FORM_ERRORS.codeLength);

    // Setup, current order: the address proved, and on to the bank — or,
    // outside Nigeria, to how they are paid, since there is no bank to check.
    if (setup && version === "v3") {
      const ok = await act.verifySetupEmail(userId, email, code, log);
      if (!ok.ok) return codeScreen(shown, ok.message);
      if (await act.isAbroad(userId)) return { screen: "ABROAD", data: { error_messages: {} } };
      return { screen: "PAYOUT", data: { error_messages: {} } };
    }

    const checked = await recall(userId);

    // Setup, the v2 order: the code was the last step.
    if (setup) {
      const done = await act.finishOnboarding(userId, email, code, log);
      if (!done.ok) return codeScreen(shown, done.message);
      return {
        screen: "DONE",
        data: {
          account_name: checked?.accountName ?? "",
          account_line: checked ? `${checked.bankName} · ${checked.accountNumber}` : "",
        },
      };
    }

    // Changing the bank: the code is what lets it go ahead.
    if (!checked) return codeScreen(shown, FORM_ERRORS.noAccount);
    const made = await act.finishChange(userId, code, checked, log);
    if (!made.ok) return codeScreen(shown, made.message);
    return {
      screen: "DONE",
      data: {
        account_name: checked.accountName,
        account_line: `${checked.bankName} · ····${checked.accountNumber.slice(-4)}`,
        effective_line: "Your invoices show this account now, unpaid ones included.",
      },
    };
  }

  /* -- The bank and the account ------------------------------------------ */
  if (req.screen === "PAYOUT" || req.screen === "MFB") {
    return checkPayout(key!, userId, req.screen, data as PayoutAsk, version, deps);
  }

  /* -- Outside Nigeria: how they are paid ---------------------------------- */
  if (req.screen === "ABROAD") {
    const method = str("pay_method").trim();
    const details = str("pay_details").replace(/\r\n?/g, "\n").trim();
    const back = (field: string, message: string) => ({
      screen: "ABROAD",
      data: { error_messages: { [field]: message } },
    });
    // No method list since 3 November 2026, and the details may be skipped;
    // a form opened before still sends a method, which is kept if valid.
    if (details && details.length < 3) return back("pay_details", "Type the details your clients need to pay you, or leave it empty.");
    if (details.length > 600) return back("pay_details", "Keep it under 600 characters.");
    if (!ticked(data.agreed)) return back("agreed", FORM_ERRORS.notAgreed);
    const known = PAY_METHODS.some((m) => m.id === method) ? method : "";
    const done = await act.completeAbroadSetup(userId, { method: known, details }, log);
    if (!done.ok) return back("pay_details", done.message);
    // The unticked box under the terms (3 November 2026): updates only with a yes.
    if (ticked(data.updates)) await setUpdates(userId, true);
    // The terms box names processing outside Nigeria (terms 6.0, GAID Art. 18(1)(e)):
    // recorded only from a form that showed that wording.
    if (data.terms_wording === TERMS_WORDING) await recordTransferConsent(userId);
    return {
      screen: "DONE",
      data: details
        ? { account_name: known || "Your payment details", account_line: details.split("\n")[0]!.slice(0, 80) }
        : { account_name: "No payment details yet", account_line: "Add them with your first invoice" },
    };
  }

  /* -- The terms, with the bank skipped (31 October 2026) ----------------- */
  if (setup && req.screen === "TERMS") {
    if (!ticked(data.agreed)) {
      // The box is required on the screen, so this is a form that skipped
      // its own check. Nothing is saved; the terms screen comes back.
      return { screen: "TERMS", data: {} };
    }
    const done = await act.completeSetupNoBank(userId, log);
    if (!done.ok) return { screen: "TERMS", data: {} };
    if (ticked(data.updates)) await setUpdates(userId, true);
    // The terms box names processing outside Nigeria (terms 6.0, GAID Art. 18(1)(e)):
    // recorded only from a form that showed that wording.
    if (data.terms_wording === TERMS_WORDING) await recordTransferConsent(userId);
    return {
      screen: "DONE",
      data: { account_name: "No bank account yet", account_line: "Send add bank in the chat to add it" },
    };
  }

  /* -- Is this you? -------------------------------------------------------- */
  if (req.screen === "CONFIRM") {
    const checked = await recall(userId);
    // v2 marked only its PAYOUT step, so its CONFIRM arrives unmarked — and
    // v1's CONFIRM never asks this server at all. Unmarked setup here is v2.
    const shape: ConfirmShape = setup && version !== "v3" ? "with_business" : "plain";
    const back = (field: string, message: string) => ({
      screen: "CONFIRM",
      data: { ...confirmData(shape, data), error_messages: { [field]: message } },
    });
    if (!ticked(data.confirmed)) return back("confirmed", FORM_ERRORS.notConfirmed);
    if (!checked) return back("confirmed", FORM_ERRORS.noAccount);

    if (setup) {
      if (!ticked(data.agreed)) return back("agreed", FORM_ERRORS.notAgreed);

      // Current order: this is the end. The account saved, the terms
      // recorded, and the screen that says it worked.
      if (version === "v3") {
        const done = await act.completeSetup(userId, checked, log);
        if (!done.ok) return back("confirmed", done.message);
        if (ticked(data.updates)) await setUpdates(userId, true);
    // The terms box names processing outside Nigeria (terms 6.0, GAID Art. 18(1)(e)):
    // recorded only from a form that showed that wording.
    if (data.terms_wording === TERMS_WORDING) await recordTransferConsent(userId);
        return {
          screen: "DONE",
          data: { account_name: checked.accountName, account_line: `${checked.bankName} · ${checked.accountNumber}` },
        };
      }

      // v2: the account saved and the code sent, for the screen after.
      const email = str("email").trim().toLowerCase();
      const started = await act.startOnboarding(userId, { businessName: str("business_name").trim(), email, checked }, log);
      return codeScreen({ email, masked: maskEmail(email) }, started.ok ? null : started.message);
    }

    const sent = await act.sendChangeCode(userId, log);
    if (!sent.ok) return back("confirmed", sent.message);
    return codeScreen({ email: sent.email, masked: maskEmail(sent.email) }, null);
  }

  log.warn({ key, screen: req.screen }, "flow endpoint asked about a screen it does not know");
  return { data: { acknowledged: true } };
}

/**
 * Which fields a CONFIRM screen declares.
 *
 * Meta checks an answer against the screen's `data` and refuses one with a
 * field the screen never mentioned, so each form's CONFIRM gets exactly its
 * own. The v2 setup form carried the business and email through it; the
 * current one saved them on the first screen and has no need to.
 */
type ConfirmShape = "plain" | "with_business";
const confirmShape = (key: string, version: Version): ConfirmShape =>
  key === "onboarding" && version === "v2" ? "with_business" : "plain";

function confirmData(shape: ConfirmShape, d: Record<string, unknown>): Record<string, string> {
  const s = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : "");
  return {
    ...(shape === "with_business" ? { business_name: s("business_name"), email: s("email") } : {}),
    account_name: s("account_name"),
    account_line: s("account_line"),
  };
}

function codeScreen(
  shown: { email: string; masked: string },
  error: string | null,
  notice: string | null = null,
): Record<string, unknown> {
  return {
    screen: "CODE",
    data: {
      email: shown.email,
      masked_email: shown.masked,
      notice: notice ?? "",
      has_notice: Boolean(notice),
      error_messages: error ? { code: error } : {},
    },
  };
}

/**
 * "Check account", from the bank screen or from the microfinance one.
 *
 * WhatsApp takes 200 options in a dropdown and Paystack lists 287 banks, 190
 * of them microfinance. So the bank screen holds every commercial bank and
 * fintech and the microfinance banks people know by name, and a last row,
 * "Microfinance bank". Picking that row is the only way to reach a second
 * screen with all 190 — everybody else sees one list and one box.
 */
async function checkPayout(
  key: string,
  userId: string,
  screen: "PAYOUT" | "MFB",
  ask: PayoutAsk,
  version: Version,
  deps: Deps,
): Promise<Record<string, unknown>> {
  const setup = key === "onboarding";
  // What a PAYOUT screen carries, so an error can send it back as it was.
  const carried = setup
    ? version === "v3"
      ? {}
      : { business_name: ask.business_name ?? "", email: ask.email ?? "" }
    : { current_line: ask.current_line ?? "" };

  const accountNumber = (ask.account_number ?? "").replace(/\D/g, "");
  const again = (message: string) =>
    screen === "MFB"
      ? { screen: "MFB", data: { account_number: accountNumber, error_messages: { mfb_bank: message } } }
      : { screen: "PAYOUT", data: { ...carried, error_messages: { account_number: message } } };

  if (accountNumber.length !== 10) return again(ACCOUNT_ERRORS.length);

  const chosen = (ask.bank ?? "").trim();

  // The one list that does not fit: on to the screen that has it. Only the
  // forms that have that screen — v1 and v2 carried a second dropdown on
  // PAYOUT itself, and send their choice in `mfb_bank`.
  // A form whose PAYOUT still carries the second dropdown sends `mfb_bank`,
  // even empty; one with the separate screen never does.
  const hasMfbScreen = (!setup || version === "v3") && !("mfb_bank" in ask);
  if (screen === "PAYOUT" && chosen === MFB_CHOICE && hasMfbScreen && !(ask.mfb_bank ?? "").trim()) {
    return { screen: "MFB", data: { account_number: accountNumber, error_messages: {} } };
  }

  const query = chosen === MFB_CHOICE || screen === "MFB" ? (ask.mfb_bank ?? "").trim() : chosen;
  if (!query) return again(chosen === MFB_CHOICE || screen === "MFB" ? ACCOUNT_ERRORS.noMfb : ACCOUNT_ERRORS.noBank);

  const bank = await (deps.find ?? findBank)(query);
  if (!bank) return again(ACCOUNT_ERRORS.noBank);

  const checked = await (deps.check ?? liveCheck)(accountNumber, bank);
  if (!checked.ok) {
    deps.log?.info({ userId, key, why: checked.why }, "form account check failed");
    return again(checked.why === "no_such_account" ? ACCOUNT_ERRORS.noSuchAccount : ACCOUNT_ERRORS.unreachable);
  }

  await (deps.remember ?? rememberChecked)(userId, {
    bankCode: bank.code,
    bankName: bank.name,
    accountNumber,
    accountName: checked.accountName,
  });

  const line = `${bank.name} · ${accountNumber}`;

  // v1: its CONFIRM closed the form itself and declared its own set.
  if (setup && version === "v1") {
    return {
      screen: "CONFIRM",
      data: {
        business_name: ask.business_name ?? "",
        email: ask.email ?? "",
        bank: ask.bank ?? "",
        mfb_bank: ask.mfb_bank ?? "",
        account_number: accountNumber,
        account_name: checked.accountName,
        account_line: line,
      },
    };
  }

  return {
    screen: "CONFIRM",
    data: {
      ...confirmData(confirmShape(key, version), { business_name: ask.business_name, email: ask.email }),
      account_name: checked.accountName,
      account_line: line,
      error_messages: {},
    },
  };
}

/**
 * The name the bank gave, kept for the steps after it.
 *
 * Nothing that comes back through the client is trusted, so every later step
 * takes the account from here, never from its own payload.
 */
async function rememberChecked(userId: string, account: Remembered): Promise<void> {
  const { state, context } = await loadConversation(userId);
  await saveConversation(userId, state, { ...context, flowChecked: account });
}

async function recallChecked(userId: string): Promise<Remembered | null> {
  const { context } = await loadConversation(userId);
  const c = context.flowChecked;
  if (!c?.bankCode || !c.accountNumber || !c.accountName) return null;
  return {
    bankCode: c.bankCode,
    bankName: c.bankName ?? c.bankCode,
    accountNumber: c.accountNumber,
    accountName: c.accountName,
  };
}

/**
 * PAYMENT, handed everything the amount screen sent and the "Paid by" box:
 * on for another currency, unless they bill from abroad, where their own
 * currency is home and they are paid to their own details anyway. Opens on
 * the draft's own choice, else their default from settings.
 */
export async function paymentStep(
  userId: string,
  sent: Record<string, unknown>,
  deps: Deps = {},
): Promise<Record<string, unknown>> {
  const act = { ...actions, ...deps.actions };
  const currency = typeof sent.currency === "string" && sent.currency ? sent.currency : "NGN";
  // Naira too since 2 November 2026: their bank or their own details.
  const naira = currency === "NGN";
  // Abroad (3 November 2026): their own details only, with the Details box,
  // so somebody who skipped them at setup can add them here.
  const show = true;
  type Row = { by: string | null; details: string | null; bank: string | null; last4: string | null };
  // Both at once (3 November 2026): the phone shows a spinner until this answers.
  const [abroad, rows] = await Promise.all([
    act.isAbroad(userId).catch(() => false),
    // Inside a promise, so even a missing database is "no answer", not a throw.
    Promise.resolve()
      .then(() =>
        db().query<Row>(
        `SELECT u.abroad_pay_by AS by, u.payment_details AS details,
                b.bank_name AS bank, b.account_last4 AS last4
           FROM users u
           LEFT JOIN LATERAL (
             SELECT bank_name, account_last4 FROM bank_accounts
              WHERE user_id = u.id AND status = 'active' ORDER BY created_at DESC LIMIT 1
           ) b ON true
          WHERE u.id = $1`,
        [userId],
        ),
      )
      .then((r) => r.rows)
      // No answer about them: the choices still show, without their details.
      .catch((): Row[] => []),
  ]);

  let options: { id: string; title: string; description?: string }[] = [];
  let chosen = "";
  let hasBank = false;
  let savedDetails = "";
  if (show) {
    const u = rows[0];
    hasBank = Boolean(u?.bank);
    savedDetails = (u?.details ?? "").split("\n")[0]!.trim();
    options = payByOptions({ bank: u?.bank ? `${u.bank}${u.last4 ? ` ·· ${u.last4}` : ""}` : null, details: u?.details ?? null, naira });
    if (abroad) options = options.filter((o) => o.id === "own");
    const had = typeof sent.pay_by === "string" ? sent.pay_by : "";
    // Naira opens on their bank; abroad on their default (link or own).
    const fallback = abroad ? "own" : naira ? "bank" : "link";
    chosen = options.some((o) => o.id === had)
      ? had
      : !naira && options.some((o) => o.id === u?.by)
        ? (u!.by as string)
        : fallback;
  }

  const base = env.PUBLIC_BASE_URL.replace(/\/$/, "");
  let noBank = show && !hasBank && !abroad;
  let addBankUrl = base;
  if (noBank) {
    try {
      addBankUrl = `${base}/bank/${await issueIdentityToken(userId)}`;
    } catch {
      // No link rather than a broken one; "add bank" in the chat still works.
      noBank = false;
    }
  }

  const data: Record<string, unknown> = {};
  for (const k of termsKeys()) if (k in sent) data[k] = sent[k];
  return {
    screen: PAYMENT_SCREEN,
    data: {
      ...data,
      show_pay_by: show,
      pay_bys: options,
      pay_by: chosen,
      show_add_bank: noBank,
      add_bank_url: addBankUrl,
      show_vat: !abroad,
      // Hidden abroad, and never added there.
      ...(abroad ? { vat: "false" } : {}),
      own_details: "",
      own_help: savedDetails
        ? `Now: ${savedDetails.length > 60 ? `${savedDetails.slice(0, 59)}…` : savedDetails}. Leave empty to keep it.`
        : abroad
          ? "E.g. M-Pesa 0712 345 678, or your bank and account number. Saved for next time."
          : "How your client should pay you. Saved for next time.",
    },
  };
}
