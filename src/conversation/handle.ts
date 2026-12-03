/**
 * Ties an inbound WhatsApp message to a reply.
 *
 *   inbound -> user -> current state -> machine -> effects -> replies -> saved
 *
 * The machine decides; this performs. Nothing here makes a product decision,
 * which is why the interesting logic stays testable without a database.
 */

import { setWeeklyOwed } from "../jobs/weekly-owed.ts";
import { noteInbound } from "../review/turns.ts";
import { sendDueReminders, withinQuietHours } from "../jobs/overdue.ts";
import { lastInvoiceAgain } from "../documents/again.ts";
import { findRedrawable, offerRedraw, redrawCaption } from "../documents/redraw.ts";
import { quotedDocument, QUOTABLE, type Quoted } from "./quoted.ts";
import { identityRequired, identityStatusOf, type IdentityStatus } from "../identity/verify.ts";
import { identityUrl } from "../http/routes/verify.ts";
import { NAIRA_PRICE, perMonthOf, proPriceFor, type ProPrice } from "../billing/price.ts";
import { brandedLimitCard } from "../billing/limit-card.ts";
import { abroadCurrencyFor, homeCurrencyFor } from "../../core/home-currency.ts";
import type { FastifyBaseLogger } from "fastify";
import { consentVersion, NEXT_CONSENT, nextConsentInForce } from "../config.ts";
import { acceptNextTerms } from "../legal/consent.ts";
import { db, tx } from "../db/pool.ts";
import { markRead, normalisePhone, sendButtons, sendText, type ReplyButton } from "../whatsapp/client.ts";
import { checkAccount, findBank } from "../payments/bank-directory.ts";
import { checkCode, issueCode } from "../lib/codes.ts";
import { sendEmail, transport, verificationEmail } from "../email/send.ts";
import { linkSentWords, sendEmailLink } from "../email/confirm.ts";
import { markEmailVerified, setEmail, recordConsent, saveBankAccount, activateBankAccount, getPendingBank } from "./store.ts";
import type { Inbound } from "../whatsapp/inbound.ts";
import {
  ABROAD_HELP,
  PHONE_PRO_HELP,
  blankForm,
  repriced,
  step,
  draftOnScreen,
  VOICE,
  LIMIT_CARD,
  UPGRADE_CARD,
  SETUP_DONE_CARD,
  type Effect,
  type PendingDoc,
  type State,
  formValues,
} from "./machine.ts";
import { CLIENTS_SCREEN, EXTRA_ITEMS, FRESH_WHO, currencyOptions, designOptions, keepChosen, planIdFor, splitForPlan } from "../whatsapp/flows/definitions.ts";
import { VAT_PERCENT } from "../parser/extract.ts";
import { forLog, type Parsed } from "../parser/schema.ts";
import { b, i, lines, para, row } from "../whatsapp/format.ts";
import { parseMessage } from "../parser/parse.ts";
import { readCorrection } from "../parser/corrections.ts";
import { formatMoney, FOREIGN, INFO, type CurrencyRead, type Foreign } from "../../core/currency.ts";
import { current as currentRate, type Quote } from "../fx/rate.ts";
import { asCommand } from "../parser/commands.ts";
import { compare as compareCivil, resolveDueDate, todayIn, type Civil } from "../../core/dates.ts";
import { defaults, env } from "../config.ts";
import { applyEdit, confirmDraft, createDraft, discardDraft, getOpenDraft, getSentForEdit } from "../documents/store.ts";
import {
  draftButtons,
  draftSummary,
  quoteButtons,
  sentMessage,
  convertedForward,
  displayPhone,
} from "../documents/summary.ts";
import { partsFor } from "../documents/parts.ts";
import { linesFromForm } from "../documents/form-lines.ts";
import { formatNaira } from "../../core/totals.ts";
import { proStartUrl } from "../billing/pro-link.ts";
import { pickerUrlFor } from "../http/routes/templates.ts";
import { clearLogo, saveLogo } from "../brand/user-logo.ts";
import {
  debtors,
  issueSummaryToken,
  documentsEverSent,
  documentPlan,
  trialOf,
  findDocument,
  foreignInvoicedToday,
  foreignNairaToday,
  planOf,
  summarise,
} from "../documents/queries.ts";
import {
  cancelManyAsk,
  cancelledManyMessage,
  cancelledMessage,
  cannotCancelMessage,
  cannotConvertMessage,
  convertedMessage,
  debtorsMessage,
  limitReachedMessage,
  limitReachedCaption,
  notFoundMessage,
  remindersStoppedMessage,
  resendMessage,
  statusMessage,
  summaryMessage,
} from "../documents/reports.ts";
import { defaultPeriod, readPeriod } from "../../core/period.ts";
import { converse, type ChatMemory } from "../chat/assistant.ts";
import { forgetRecentRender, prepareDocumentPdf, renderDocumentPdf } from "../documents/pdf.ts";
import { deliverPaidToClient, receiptForDocument } from "../email/paid-delivery.ts";
import { emailDocumentToClient } from "../email/client-delivery.ts";
import { whatsappDocumentToClient } from "../documents/client-whatsapp.ts";
import { cancelDocument, convertQuote, findForResend, openForReminders, previewCancel, stopReminders } from "../documents/actions.ts";
import {
  accountInForce,
  cancelPendingChange,
  pendingChange,
  scheduleBankChange,
} from "../settings/bank-change.ts";
import { raiseSecurityAlert } from "../settings/alerts.ts";
import { openSubscription, stateOf } from "../billing/subscription.ts";
import {
  deductChosen,
  proPayLabel,
  proPayLink,
  proPayPrompt,
  proActive,
  proOffer,
  trialSentLine,
  proNudge,
  lastFreeLeft,
  proRenewOffer,
} from "../billing/messages.ts";
import { renewalOpen } from "../billing/subscription.ts";
import { settingsMenu, settingsList, bankChangeScheduled, deletionStarted } from "../settings/messages.ts";
import { settingsUrlFor } from "../settings/page-token.ts";
import { sendCta, sendFlow, sendList } from "../whatsapp/client.ts";
import { helpButtons } from "./menu.ts";
import { DEFAULT_TEMPLATE, TEMPLATES } from "../pdf/templates.ts";
import { flowId } from "../whatsapp/flows/register.ts";

/**
 * What counts as STOP when a payout change is waiting.
 *
 * Deliberately close to the bare word. "stop reminders" is a different and
 * far less urgent request, and reading it as this one would quietly leave
 * somebody's reminders on while telling them their bank change was cancelled.
 */
const STOPS_A_CHANGE = /^(stop|stop it|cancel|cancel it|stop the change|cancel the change)[.!]?$/i;

/**
 * How many sent documents still carry the "pick a design" offer.
 *
 * Two, because the first invoice is a busy moment and the offer is easy to
 * miss. Not more, because every one of them is a chargeable message asking
 * again about something the user has already not acted on.
 */
const DESIGN_OFFER_LIMIT = 2;

/**
 * The menu, tappable, with the typed one as its fallback.
 *
 * Both callers go through here. The first version of this lived only inside
 * the `show_help` effect, which meant a greeting and an opened chat — the two
 * moments somebody is most likely to be seeing this product for the first
 * time — still got a wall of slash commands nobody can tap.
 */
async function sendMenu(
  userId: string,
  phone: string | undefined,
  fallback: string,
  log: FastifyBaseLogger,
): Promise<string | null> {
  if (!phone) return fallback;

  const sent = await sendButtons(phone, {
    headerImage: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/brand/cheatsheet.jpg`,
    body: VOICE.helpCaption,
    buttons: helpButtons(),
  });

  if (sent.ok) {
    await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
    return null;
  }

  log.warn({ userId, reason: sent.reason }, "cheat sheet failed, sending the menu as words");
  return fallback;
}

/**
 * Whether this person can start another document, and the card if they cannot.
 *
 * Asked before the form opens, not after it comes back. It used to be asked
 * only in `save_draft`, which is the moment a filled-in form arrives — so the
 * answer was "you have run out" delivered to somebody who had just typed a
 * client, an amount and a description into four fields. The work was thrown
 * away and the refusal read as a bug.
 *
 * Returns null when there is room. Returns the words-only message when there
 * is not and the card could not be sent, so the caller can push it as text.
 */
async function limitCard(
  userId: string,
  phone: string | undefined,
  log: FastifyBaseLogger,
): Promise<{ stop: false; plan: "free" | "pro" } | { stop: true; words: string | null }> {
  /*
   * Paying, or trial documents left (19 October 2026): go ahead, with every
   * Pro feature. The plan is handed back rather than asked again, because
   * the draft summary has to say what the user will be paid and a second
   * query is a second answer, which is how a summary ends up disagreeing
   * with the gate that let it through.
   */
  const trial = await trialOf(userId);
  if (trial.paid || trial.left > 0) return { stop: false, plan: "pro" };

  log.info({ userId, used: trial.used, allowance: trial.allowance }, "trial used up");
  const perMonth = perMonthOf(await proPriceFor(userId, log, "year"));
  const words = limitReachedMessage(trial.allowance, perMonth);
  if (!phone) return { stop: true, words };

  // Their own last invoice on the card when it can be drawn; the stock card
  // when it cannot (billing/limit-card.ts).
  const owed = (await proOutcomeFor(userId, todayIn(defaults.behaviour.timezone))).owedKobo;
  const sent = await sendButtons(phone, {
    headerImage: (await brandedLimitCard(userId, trial.allowance, log, owed)) ?? LIMIT_CARD,
    body: limitReachedCaption(trial.allowance, perMonth, owed),
    // The id is the word the parser already reads, so tapping this and typing
    // "upgrade" are the same message arriving by different routes.
    buttons: [{ id: "upgrade", title: "Get Pro" }],
  });

  if (sent.ok) {
    await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
    return { stop: true, words: null };
  }

  log.warn({ userId, reason: sent.reason }, "limit card failed, sending the limit as words");
  return { stop: true, words };
}

/**
 * The Pro offer's button: "Pay ₦3,000", opening Paystack's checkout.
 *
 * Sent here rather than through `reply` because it is a link button, which
 * `reply` does not send. False when it could not go, and the caller says the
 * same thing with the link in words.
 */
async function sendProButton(
  userId: string,
  phone: string | undefined,
  body: string,
  headerImage: string | undefined,
  log: FastifyBaseLogger,
  price: ProPrice = NAIRA_PRICE,
): Promise<boolean> {
  if (!phone) return false;
  const sent = await sendCta(phone, {
    body,
    label: proPayLabel(price),
    url: proStartUrl(userId, price.term),
    // The card has the naira price painted on it: not for a price abroad.
    ...(headerImage && !price.abroad ? { headerImage } : {}),
  });
  if (sent.ok) {
    await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
    return true;
  }
  log.warn({ userId, reason: sent.reason }, "Pro checkout button failed, sending the link as words");
  return false;
}

/**
 * The terms, as a form rather than two links.
 *
 * Nobody opens a legal page on their phone in the middle of signing up, so
 * the links version meant people agreeing to something they had not read —
 * the situation consent exists to avoid. The form says the five things that
 * actually affect somebody and keeps the full documents one tap away.
 *
 * Returns false when there is no form to send, and the caller falls back to
 * the message and the button. That path is not theoretical: Meta will not
 * publish a Flow until the business is verified, and nobody should be unable
 * to finish signing up because of it.
 */
/**
 * What stops a draft going out for want of a bank account (31 October 2026),
 * or null. Nothing for somebody abroad, who is paid to their own details, or
 * for a quote, which is not paid at all.
 */
async function bankGate(
  userId: string,
  draftId: string,
  phone: string | undefined,
  withoutBank: boolean,
): Promise<{ words: string; buttons: ReplyButton[] } | null> {
  if (abroadCurrencyFor(phone) || (await accountInForce(userId))) return null;
  const { rows } = await db().query<{ type: string; currency: string; pay_by: string | null; asked: boolean }>(
    `SELECT d.type, d.currency, d.pay_by, u.sent_without_bank_at IS NOT NULL AS asked
       FROM documents d JOIN users u ON u.id = d.user_id WHERE d.id = $1`,
    [draftId],
  );
  const d = rows[0];
  if (!d || d.type === "quote") return null;
  const add: ReplyButton = { id: "add bank account", title: "Add bank account" };

  if (d.currency !== "NGN") {
    if (d.pay_by === "own") return null;
    return {
      words: para(
        `🌍 ${b("A card payment from abroad is paid into your bank account, and you have not added one yet.")}`,
        `Add it, then tap ${b("Send it")} again.`,
      ),
      buttons: [add],
    };
  }

  if (withoutBank || d.asked) return null;
  return {
    words: para(
      `🏦 ${b("You have not added a bank account yet.")}`,
      "Your client needs it to pay you. Without it, the invoice tells them to contact you for payment details.",
    ),
    buttons: [add, { id: "send without bank", title: "Send without it" }],
  };
}

async function sendConsentForm(
  userId: string,
  phone: string | undefined,
  log: FastifyBaseLogger,
): Promise<boolean> {
  const id = await flowId("consent");
  if (!id || !phone) return false;

  const sent = await sendFlow(phone, {
    body: VOICE.consentFormBody,
    cta: "Read and agree",
    flowId: id,
    token: `consent:${userId}`,
    screen: FLOW_SCREEN.consent,
    draft: env.WA_FLOWS_DRAFT === "true",
  });

  if (!sent.ok) {
    log.warn({ userId, reason: sent.reason }, "consent form failed, asking in words");
    return false;
  }

  await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
  return true;
}

/**
 * The bank-change form, opened on the current account.
 *
 * False when there is no published form or it would not send, and the caller
 * falls back to the chat's code-then-sentence path.
 */
async function sendPayoutForm(
  userId: string,
  phone: string | undefined,
  log: FastifyBaseLogger,
): Promise<boolean> {
  const id = await flowId("payout_change");
  if (!id || !phone) return false;

  const sent = await sendFlow(phone, {
    body: "🏦 Change where your money lands. The new account is checked with your bank before anything moves.",
    cta: "Change account",
    flowId: id,
    token: `payout_change:${userId}`,
    screen: "PAYOUT",
    data: { current_line: await currentAccountLine(userId), error_messages: {} },
    draft: env.WA_FLOWS_DRAFT === "true",
  });

  if (!sent.ok) {
    log.warn({ userId, reason: sent.reason }, "bank change form failed, asking in words");
    return false;
  }
  await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
  return true;
}

/** The screen each Flow opens on. */
const FLOW_SCREEN = {
  onboarding: "BUSINESS",
  business_details: "DETAILS",
  // The copies with nothing filled in: see FRESH_WHO in definitions.ts.
  invoice: FRESH_WHO,
  quote: FRESH_WHO,
  consent: "TERMS",
  request: "WORK",
} as const;
import { draftCard } from "../documents/receipt-card.ts";
import { owedCard } from "../documents/owed-card.ts";
import { periodCard } from "../documents/period-card.ts";
import { emailStatement, statementPeriod } from "../documents/statement.ts";
import { invoiceableKobo } from "../../core/amount.ts";
import { totalsFor } from "../../core/totals.ts";
import { MFB_CHOICE } from "../whatsapp/flows/banks.ts";
import { currentAccountLine, sendWelcome } from "../whatsapp/flows/actions.ts";
import { sendDocument, uploadDocument } from "../whatsapp/client.ts";
import {
  loadConversation,
  recordInbound,
  hasChosenTemplate,
  recordOutbound,
  reopenAccount,
  saveConversation,
  setBusinessName,
  confirmBusinessName,
  upsertUser,
  type Conversation,
} from "./store.ts";
import { documentLink } from "../documents/links.ts";
import { recordSource, sourceOf } from "./source.ts";
import { claimUpdatesQuestion, setUpdates, UPDATES_BUTTONS, UPDATES_QUESTION } from "../broadcast/announce.ts";
import { clearSignature, issueSignatureToken } from "../brand/signature.ts";
import { signatureUrl } from "../http/routes/signature.ts";
import { accountToStamp, bankDetailsOf, deliveryFor } from "../documents/bank-details.ts";
import { findPayableByNumber, recordOfflinePayment } from "../payments/offline.ts";
import { renderSamplePdf } from "../documents/sample.ts";

export async function handleInbound(msg: Inbound, log: FastifyBaseLogger): Promise<void> {
  const user = await upsertUser(msg.from);
  // Where they came from, once, from their first message (3 November 2026).
  if (!msg.replay) void recordSource(user.id, sourceOf(msg));

  /*
   * Both of these need the user and neither needs the other, so they go
   * together. The database is in Ireland and the server is not, which puts
   * about 160ms on every round trip — sequencing two independent reads costs
   * a fifth of a second of pure waiting, and a turn only has a handful of
   * those to spend.
   *
   * On a redelivery this reads a conversation it then throws away. That is a
   * wasted read on the rare path to save a round trip on the common one.
   */
  const [first, loaded] = await Promise.all([
    // Meta redelivers on any doubt. Storing the id first means a repeat stops
    // here rather than producing a second reply to the same sentence.
    //
    // A replay has no id to store, because nothing was delivered: it is a
    // sentence this service is handing back to itself. See `Inbound.replay`.
    msg.replay ? Promise.resolve(true) : recordInbound(user.id, msg.waMessageId, msg.kind),
    loadConversation(user.id),
  ]);

  if (!first) {
    log.info({ waMessageId: msg.waMessageId }, "duplicate delivery ignored");
    return;
  }

  // For the daily review of the bot's answers (src/review), masked.
  if (!msg.replay) void noteInbound(user.id, { kind: msg.kind, text: msg.text, quoted: msg.kind === "text" && Boolean(msg.repliedTo) });

  /*
   * Somebody is writing to us after closing their account.
   *
   * This used to return here and the number simply went dead: every message
   * after the closing one was read, logged and dropped, with nothing sent
   * back and no way to find out why. Closing is a thing people do and then
   * reconsider — that is the ordinary reason to write to us again — so the
   * message reopens the account and setup starts from the first question.
   *
   * Nothing of the old arrangement returns with it. `reopenAccount` says what
   * survives and what does not.
   */
  const reopened = user.status === "closed";
  if (reopened) {
    await reopenAccount(user.id);
    log.warn({ userId: user.id }, "closed account reopened by a message");
  }

  // The conversation was read before the reopening wiped it, and its context
  // describes an account that no longer exists.
  const saved: Conversation = reopened ? { state: "new", context: {} } : loaded;

  // Blue ticks and the typing bubble, before the thinking starts. Not awaited:
  // it is decoration, and the reply must not wait on a read receipt.
  if (!msg.replay) void markRead(msg.waMessageId, { typing: true, to: msg.from });

  // Said before setup begins, so the fresh questions are not a surprise to
  // somebody who expects us to remember them.
  if (reopened) await reply(user.id, msg.from, [VOICE.welcomeBack], log);

  // A paused account is paused whatever the conversation last said.
  const state: State = user.status === "paused" ? "paused" : saved.state;

  /*
   * Somebody opened the chat and has not said anything yet.
   *
   * There is no message to parse and no state to advance: this is the one
   * moment to say what the product is, to a person looking at an empty screen
   * who was probably just handed the number by somebody else.
   */
  if (msg.kind === "welcome") {
    /*
     * The same card and form a first message gets (31 October 2026).
     *
     * This used to ask "What is your business called?" as plain text and
     * save nothing, so the answer arrived at a `new` conversation, was taken
     * as an opening "hi", and got the card and the form anyway: the name they
     * typed was dropped. Now the form is open from the start, and a name typed
     * instead of filling it in is kept, because `onboarding:form` reads typed
     * words as the business name.
     */
    if (state === "new") {
      const today = todayIn(defaults.behaviour.timezone);
      const opening = step("new", {}, { text: "", today }, consentVersion());
      const outcome = await runEffects(opening.effects, user.id, undefined, log, { today, phone: msg.from });
      await saveConversation(user.id, outcome.failed ? "new" : (outcome.holdAt ?? opening.next), opening.context);
      if (outcome.lines.length) await reply(user.id, msg.from, outcome.lines, log);
      return;
    }
    const words = await sendMenu(user.id, msg.from, VOICE.helpIdle, log);
    if (words) await reply(user.id, msg.from, [words], log);
    return;
  }

  /*
   * An image might be a logo (F21), so we ask.
   *
   * It used to be saved as one on sight, on the reasoning that the only
   * sensible thing to send an invoicing bot is a logo. That is not what
   * happens. People send screenshots — a bank alert, a chat with a client,
   * an invoice that looks wrong — and every one of them silently replaced
   * the logo on all their future invoices, with a confirmation message that
   * is easy to scroll past.
   *
   * One question costs one message and removes the whole class of it. The
   * picture is not downloaded until the answer, so a screenshot costs
   * nothing but the question.
   *
   * Still handled before the machine, because a picture arrives unannounced
   * and must not disturb a draft somebody is halfway through confirming.
   */
  if (msg.kind === "image" && msg.mediaId) {
    await saveConversation(user.id, "awaiting_logo_confirm", {
      ...saved.context,
      pendingLogo: msg.mediaId,
    });
    await reply(user.id, msg.from, [VOICE.isThisYourLogo], log, VOICE.logoButtons());
    return;
  }

  /*
   * A submitted form.
   *
   * Handled before the machine, like an image is, because it arrives as a
   * whole set of answers at once rather than as the reply to the question the
   * conversation happens to be on. Its `flow_token` says which form it was and
   * who it belongs to — checked against this user, because the token travels
   * through the client and nothing that comes back from there is trusted.
   */
  if (msg.flow) {
    const [key, tokenUser, tokenPhone] = msg.flow.token.split(":");
    // The waitlist's setup form names its person by number, not by id
    // (jobs/broadcast.ts). The same person, as long as it is their number.
    const byPhone = key === "onboarding" && tokenUser === "wa" && tokenPhone === msg.from.replace(/\D/g, "");
    if (tokenUser !== user.id && !byPhone) {
      log.warn({ userId: user.id, tokenUser }, "flow token does not match the sender");
      return;
    }
    if (key === "onboarding") {
      // The form that finished everything itself ends with `done`. One
      // without it is the older form, still open on somebody's phone, and
      // takes the path it always did.
      if (msg.flow.fields.done === "1") {
        await finishSetupFromForm(user.id, msg.from, log);
        return;
      }
      await handleOnboardingForm(user.id, msg.from, msg.flow.fields, log);
      return;
    }
    if (key === "payout_change") {
      // Nothing to say. The form showed the change on its last screen, and
      // the security alert has already gone to WhatsApp and email — which is
      // the one message F17 insists on.
      log.info({ userId: user.id }, "bank change form closed");
      return;
    }
    if (key === "consent") {
      await handleConsentForm(user.id, msg.from, msg.flow.fields, log);
      return;
    }
    if (key === "business_details") {
      await handleDetailsForm(user.id, msg.from, msg.flow.fields, log);
      return;
    }
    if (key === "invoice" || key === "quote" || key === "request") {
      // "invoice:<user>:edit:<id>": the form sent to change a sent invoice.
      const tokenParts = msg.flow.token.split(":");
      const editId = key === "invoice" && tokenParts[2] === "edit" ? (tokenParts[3] ?? null) : null;
      await handleInvoiceForm(
        key === "request" ? "payment_request" : key,
        user.id,
        msg.from,
        msg.flow.fields,
        user.businessName ?? undefined,
        log,
        todayIn(defaults.behaviour.timezone),
        editId,
      );
      return;
    }
    log.warn({ userId: user.id, key }, "a form we do not know");
    return;
  }

  // Anything else that is not text has no words to act on yet. Say so rather
  // than letting it fall through the machine as an empty message.
  if (msg.kind !== "text" && msg.kind !== "interactive" && !msg.text) {
    await reply(
      user.id,
      msg.from,
      [
        para(
          `📎 ${b("I can only read text and images.")}`,
          "Send me a line like " + i("Invoice Tunde 20k for logo design") + ".",
        ),
      ],
      log,
    );
    return;
  }

  const today = todayIn(defaults.behaviour.timezone);
  const text = msg.text ?? "";

  /*
   * The payment details asked for after an invoice form (see
   * `handleInvoiceForm`). Anything that reads as a command is not them: the
   * wait is dropped and the message handled as usual.
   */
  const waitingDoc = (saved.context as { awaitingPayDetails?: PendingDoc }).awaitingPayDetails;
  if (waitingDoc && state === "idle" && text.trim()) {
    const details = text.replace(/\r\n?/g, "\n").trim();
    if (!asCommand(details) && looksLikePayDetails(details)) {
      await db().query(`UPDATE users SET payment_details = $2 WHERE id = $1`, [user.id, details.slice(0, 600)]);
      log.info({ userId: user.id }, "payment details given for an invoice abroad");
      const outcome = await runEffects([{ type: "save_draft", doc: waitingDoc }], user.id, user.businessName ?? undefined, log, {
        today,
        phone: msg.from,
      });
      await saveConversation(
        user.id,
        outcome.holdAt ?? (outcome.draftId ? "awaiting_confirm" : "idle"),
        outcome.draftId
          ? {
              doc: waitingDoc,
              draftId: outcome.draftId,
              ...(saved.context.editingId
                ? { editingId: saved.context.editingId, editingNumber: saved.context.editingNumber }
                : {}),
            }
          : {},
      );
      await reply(
        user.id,
        msg.from,
        [`✅ ${b("Saved.")} These go on this invoice, and on the next ones you send with your own details. Change them any time in ${b("settings")}.`, ...outcome.lines],
        log,
        outcome.buttons,
        outcome.buttonsImage,
      );
      return;
    }
    await saveConversation(user.id, "idle", {});
  }

  /*
   * Send it, Discard or Change it, tapped under an older draft (9 October
   * 2026). The ids are the same on every draft, so a tap under draft A while
   * draft B waits used to send or discard B. A button reply names the message
   * it was under; one sent before the current draft existed is not about it.
   */
  if (msg.kind === "interactive" && msg.repliedTo && state === "awaiting_confirm") {
    const draftId = (saved.context as { draftId?: string }).draftId;
    const tapped = text.trim().toLowerCase();
    if (draftId && draftButtons().some((x) => x.id === tapped)) {
      const { rows: stale } = await db().query<{ stale: boolean }>(
        `SELECT m.created_at < d.created_at AS stale
           FROM messages m, documents d
          WHERE m.wa_message_id = $1 AND m.user_id = $2 AND d.id = $3`,
        [msg.repliedTo, user.id, draftId],
      );
      if (stale[0]?.stale) {
        log.info({ userId: user.id }, "draft button tapped under an older draft");
        await reply(
          user.id,
          msg.from,
          [`↩️ That button is under an older draft. Use the buttons on the latest one, just above.`],
          log,
        );
        return;
      }
    }
  }

  // The parser runs here, not in the machine: it is asynchronous and the
  // machine is a pure function. Only the states that can act on a parse pay
  // for one — onboarding answers are a bank number and an email, and putting
  // those through a model would cost money to learn nothing.
  /*
   * A correction is read before the model, not after it.
   *
   * With a draft on screen, "make it 400k" and "due friday" are the two most
   * common things anybody types, and `readCorrection` understands both for
   * nothing. Asking the model first cost between one and five seconds to be
   * told "unknown", and then the correction reader answered it anyway — a
   * whole model call spent on a question we had already answered.
   *
   * The command check comes first of all, so "yes" and "no" are never mistaken
   * for a correction.
   */
  /*
   * A correction is in the invoice's currency, not the message's.
   *
   * "make it 600" against a dollar draft means six hundred dollars, and there
   * is nothing in those three words that could say so. The draft is what
   * says it.
   */
  const draftCurrency = saved.context.doc?.foreign?.currency;
  const correctionMoney: CurrencyRead = draftCurrency
    ? { kind: "foreign", currency: draftCurrency, amountMinor: null }
    : { kind: "naira" };

  const typedCorrection =
    state === "awaiting_confirm" && !asCommand(text)
      ? readCorrection(text, today, correctionMoney)
      : null;

  // Nothing left to work out: the correction is the whole message.
  const needsParse = NEEDS_PARSE.has(state) && !typedCorrection;

  /*
   * The draft goes to the model with the message, whenever there is one.
   *
   * Without it, a reply to "Send it?" arrives as a sentence with no subject —
   * "correct the work, it is photography" was answered with "I did not catch
   * that", which is this product asking somebody to guess its phrasing. With
   * it the model can say `correct_draft` and name the field, and the amounts
   * and dates it returns are still strings that our own code converts.
   */
  const onScreen =
    state === "awaiting_confirm" && saved.context.doc ? draftOnScreen(saved.context.doc) : null;
  const reading = needsParse
    ? await parseMessage(text, { today, onScreen, correctionMoney, home: abroadCurrencyFor(msg.from) })
    : null;

  /*
   * Read for free if possible, by the model if not.
   *
   * The two are the same shape by the time they get here, so the machine has
   * one correction path and not two. The free reader still wins where it
   * matched: it is instant, it costs nothing, and on the shapes it knows it is
   * more reliable than a model is.
   */
  const correction =
    typedCorrection ??
    (state === "awaiting_confirm" && reading?.ok ? reading.parsed.correction : null);

  /*
   * Section 5: "A new command always wins over a pending question, so users
   * are never trapped."
   *
   * The settings and onboarding steps do not run the parser — their answers
   * are a bank number or a menu choice, and a model call would cost money to
   * learn nothing. But somebody halfway through settings who types "who owes
   * me" still means it, so the free command check runs even there.
   */
  const escaping = !needsParse ? asCommand(text) : null;

  /*
   * STOP, while a bank change is waiting to take effect.
   *
   * This is the one message in the product that has to work. The security
   * notice says "reply STOP on WhatsApp and we will cancel it", and the
   * twenty-four hour delay exists so that somebody whose WhatsApp has been
   * taken over has a window to use it.
   *
   * It did not work. "stop" reads as a rejection — it is on the same list as
   * "no" and "cancel" — so at idle it answered "there is no draft waiting"
   * and the change went ahead. The cancel branch existed, but only on the
   * confirmation question, which is before the change is scheduled and not
   * the moment anybody needs it.
   *
   * Handled here rather than in the machine because the machine is pure and
   * cannot ask whether a change is pending. It runs before everything: a
   * scheduled payout change is the only thing on this number where being a
   * few seconds late matters, and nothing else it might have meant is worth
   * more than getting it wrong.
   *
   * Narrow on purpose. Only a message that is essentially the word itself —
   * not "stop reminders", which is a different and much less urgent thing.
   */
  if (STOPS_A_CHANGE.test(text.trim()) && (await cancelPendingChange(user.id))) {
    log.warn({ userId: user.id }, "scheduled bank change cancelled by STOP");
    await reply(
      user.id,
      msg.from,
      [
        para(
          `\u{1F6D1} ${b("Stopped.")}`,
          lines(
            "Your payout account has not changed and nothing is scheduled.",
            "Money keeps going where it was going.",
          ),
          i("If you did not ask for that change, email hello@balans.ng now."),
        ),
      ],
      log,
    );
    return;
  }

  const parsed = reading?.ok
    ? reading.parsed
    : escaping
      ? commandAsParsed(escaping)
      : undefined;

  /*
   * A price written in dollars or pounds needs three things the machine
   * cannot get for itself: the plan, a rate, and the network to fetch it.
   *
   * So they are got here, and the machine is handed a rate or nothing. Two of
   * the outcomes end the turn on their own words — the free plan, and no rate
   * to be had — because neither should produce a draft. The third hands over
   * a quote and the conversation carries on as any other invoice.
   */
  /*
   * Section 6: "If the user edits the amount, re-quote with the current
   * rate." An edit makes a different invoice, and pricing a different invoice
   * at a rate fetched for the one before it is the one case where the locked
   * rate is the wrong answer.
   *
   * Only for a correction that touches the money. Everything else — a new due
   * date, a client's email, a reworded line — keeps the rate the draft was
   * agreed at, which is the whole point of locking it.
   */
  const repricing =
    draftCurrency &&
    correction &&
    (correction.totalKobo !== undefined ||
      correction.setLineAmount !== undefined ||
      Boolean(correction.addLines?.length) ||
      correction.removeLine !== undefined)
      ? draftCurrency
      : undefined;

  const abroad = await priceAbroad(user.id, parsed, log, repricing, msg.from);
  if (abroad.stop) {
    await reply(user.id, msg.from, [abroad.words], log);
    return;
  }

  const result = step(
    state,
    saved.context,
    {
      text,
      profileName: msg.profileName,
      today,
      parsed,
      quote: abroad.quote,
      parseFailed: reading && !reading.ok ? reading.reason : undefined,
      correction,
      // A tap is unambiguous in a way typing is not, and the machine cannot
      // tell from the text alone: a row id arrives as ordinary words.
      tapped: msg.kind === "interactive",
    },
    consentVersion(),
  );

  if (reading) {
    log.info(
      { userId: user.id, state, ...(reading.ok ? forLog(reading.parsed) : { failed: reading.reason }), latencyMs: reading.latencyMs },
      "parsed",
    );
  }

  // Out before the work, so a bank lookup or a code check is not a silent gap.
  if (result.ack?.length) await reply(user.id, msg.from, result.ack, log);

  const outcome = await runEffects(result.effects, user.id, result.context.businessName, log, {
    draftId: saved.context.draftId,
    today,
    text,
    parsed: reading?.ok ? reading.parsed : undefined,
    phone: msg.from,
    changing: saved.context.changing as never,
    editingId: saved.context.editingId,
    editingNumber: saved.context.editingNumber,
    chat: saved.context.chat,
    quoted:
      msg.kind === "text" && msg.repliedTo
        ? await quotedDocument(user.id, msg.repliedTo).catch(() => undefined)
        : undefined,
  });

  // An effect can refuse to let the conversation move on: a wrong code must not
  // reach the consent step just because the machine hoped it would. A faulted
  // effect goes further and stays where it started, because the state it was
  // heading for assumes work that may not have happened.
  const next = outcome.failed ? state : (outcome.holdAt ?? result.next);

  // And when it refuses, the machine's own replies describe a future that did
  // not happen. Sending them anyway produces the worst kind of message pair -
  // "what is your email?" immediately followed by "I could not set up your
  // payouts" — so the effect's account of events replaces them.
  const replies =
    outcome.holdAt || outcome.failed ? outcome.lines : [...result.replies, ...outcome.lines];

  // The resolved name is what the next turn asks them to confirm.
  let context = outcome.resolvedName
    ? { ...result.context, resolvedAccountName: outcome.resolvedName }
    : result.context;

  // A draft only has an id once it has been written, so the id comes back out
  // of the effect rather than going in with it.
  if (outcome.draftId) context = { ...context, draftId: outcome.draftId };
  if (outcome.pendingBankChange) context = { ...context, changing: outcome.pendingBankChange };
  if (outcome.awaitPayDetails) context = { ...context, awaitingPayDetails: outcome.awaitPayDetails };
  if (outcome.clearDraft) {
    const { doc: _doc, draftId: _id, editingId: _e, editingNumber: _n, ...rest } = context;
    context = rest;
  }
  if (outcome.editing) context = { ...context, editingId: outcome.editing.id, editingNumber: outcome.editing.number };
  // A draft an effect wrote by itself (a sent invoice opened for changing):
  // the machine never saw it, and a typed correction needs it.
  if (outcome.doc) context = { ...context, doc: outcome.doc };
  if (outcome.chat) context = { ...context, chat: outcome.chat };

  // The effect owns the last message when it added lines, so its buttons win.
  // When an effect held or faulted, the machine's question was never asked and
  // its buttons would answer nothing.
  const buttons =
    outcome.buttons ?? (outcome.holdAt || outcome.failed ? undefined : result.buttons);

  /*
   * The picture goes with the effect's buttons, and only with those.
   *
   * A card is the header of one specific message. If the effect did not add
   * the buttons — because it held, or faulted, and the machine's question is
   * the one being asked — then the message the card belongs above was never
   * sent, and putting it over an unrelated question is worse than dropping it.
   */
  const buttonsImage = outcome.buttons ? outcome.buttonsImage : undefined;

  /*
   * Setup has just finished and a sentence has been waiting the whole time.
   *
   * Taken off the context before it is saved, so this can only happen once.
   * If the replay itself fails, what it was going to build is lost — which
   * is the right way round: the alternative is a sentence that produces a
   * draft every time the conversation touches idle.
   */
  const opener = next === "idle" ? context.opener : undefined;
  if (opener) {
    const { opener: _replayed, ...rest } = context;
    context = rest;
  }

  await saveConversation(user.id, next, context);
  await reply(user.id, msg.from, replies, log, buttons, buttonsImage);

  // Left a state the sentence did not fit (settings, 9 November 2026): it is
  // answered now from idle, as if that state had never opened. Once only: a
  // replay never asks for another.
  if (outcome.replay && !msg.replay) {
    await replayOpener(user.id, msg.from, outcome.replay, log);
    return;
  }

  if (next === "idle" && !opener && !result.effects.some((e) => NO_PRO_NUDGE.has(e.type))) {
    const nudge = await proNudgeLine(user.id, log).catch(() => null);
    if (nudge) await reply(user.id, msg.from, [nudge], log);
  }

  log.info(
    { userId: user.id, from: state, to: next, effects: result.effects.map((e) => e.type) },
    "conversation advanced",
  );

  if (opener) await replayOpener(user.id, msg.from, opener, log);
}

/**
 * Hands the sentence somebody opened with back to ourselves, now they have an
 * account to do it with.
 *
 * Through the front door on purpose. Everything that turns "invoice Tunde 20k
 * for logo design, due Friday" into a draft — the parser, the machine, the
 * effects, the plan limits — is in the path a typed message takes, and a
 * second path that built drafts its own way would be a second path that could
 * be wrong about money.
 *
 * Never throws. Setup has already succeeded and been confirmed; a draft that
 * cannot be built is a disappointment, not a failure, and the person can type
 * the sentence again.
 */
async function replayOpener(
  userId: string,
  phone: string,
  text: string,
  log: FastifyBaseLogger,
): Promise<void> {
  try {
    log.info({ userId }, "replaying a sentence from idle");
    await handleInbound(
      {
        // Nothing stores this: a replay skips `recordInbound` because nothing
        // was delivered. It is here because an Inbound has to have one.
        waMessageId: `replay:${userId}`,
        from: phone,
        kind: "text",
        text,
        sentAt: new Date(),
        replay: true,
      },
      log,
    );
  } catch (e) {
    log.error({ userId, err: (e as Error).message }, "could not replay the opening message");
  }
}

/**
 * Performs what the machine asked for.
 *
 * Several of these depend on parts that do not exist yet. Rather than fail
 * silently or pretend, each returns a line saying plainly where it stops —
 * the design system's rule is that we never promise what the product cannot
 * do yet.
 */
type EffectOutcome = {
  lines: string[];
  /** A sentence to answer again from idle, once this turn is saved (replay_text). */
  replay?: string;
  holdAt?: State;
  /**
   * An effect threw.
   *
   * Distinct from `holdAt`, which is a deliberate refusal with something to
   * say. This is a fault: the conversation stays exactly where it was, because
   * we do not know how much of the work happened.
   */
  failed?: true;
  resolvedName?: string;
  /** Set by save_draft, so the next turn knows which row "yes" refers to. */
  draftId?: string;
  /** Set once a draft is gone, so the conversation stops pointing at it. */
  clearDraft?: boolean;
  /** Set by edit_sent: the sent invoice the next draft goes into. */
  editing?: { id: string; number: number };
  /** A form that could not be sent, so its words-only fallback went instead. */
  flowFell?: true;
  /** The draft an effect wrote on its own, for the next turn's corrections. */
  doc?: PendingDoc;
  /** The conversation so far with the assistant, for the next question. */
  chat?: ChatMemory;
  /**
   * Tappable answers for the last line this effect produced.
   *
   * Needed here as well as on the machine's `Step` because an effect's lines
   * come after the machine's, so an effect that ends in a question — the draft
   * summary asking "Send it?" — owns the last message of the turn.
   */
  buttons?: ReplyButton[];
  /**
   * A picture above the button message.
   *
   * Only meaningful with `buttons`, because reply buttons are the one
   * interactive type Meta accepts an image header on — a list is rejected
   * outright. See `sendButtons`.
   */
  buttonsImage?: string;
  /** An invoice held until they say how their client pays (abroad, none saved). */
  awaitPayDetails?: PendingDoc;
  /** A resolved bank change, waiting on the user's yes. */
  pendingBankChange?: {
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
    subAccountCode: string | null;
  };
};

/**
 * The states where a message is worth reading.
 *
 * Everything else is answering a specific question with a specific thing, and
 * a parse would cost a model call to be told what we already knew.
 */
const NEEDS_PARSE = new Set<State>([
  "idle",
  // "Is this your logo?" takes yes or no for free, through asCommand. Anything
  // else is read as an ordinary message and has to be understood, or somebody
  // who sends a screenshot and then types an invoice loses the invoice.
  "awaiting_logo_confirm",
  "awaiting_confirm",
  "awaiting_field:client_name",
  "awaiting_field:amount",
  "awaiting_field:description",
  "awaiting_field:due_date",
]);

/** Intents that mean "forget the draft and do this instead". */
const ACTIONS = new Set([
  "confirm", "reject", "debtors", "summary", "settings", "upgrade", "referral",
  "status", "cancel_document", "cancel_documents", "resend_document", "convert_quote",
  "create_invoice", "create_quote",
]);

async function runEffects(
  effects: Effect[],
  userId: string,
  businessName: string | undefined,
  log: FastifyBaseLogger,
  ctx: {
    draftId?: string;
    today: Civil;
    /** The message as sent, for the period in "how did I do last month?". */
    text?: string;
    parsed?: Parsed;
    /** Where to send a file, which does not go through the reply path. */
    phone?: string;
    /** A sent invoice being changed (9 October 2026). */
    editingId?: string;
    editingNumber?: number;
    /** The last few questions and answers (src/chat). */
    chat?: ChatMemory;
    /** The message they replied to, and the document behind it (conversation/quoted.ts). */
    quoted?: Quoted;
    /** A bank change resolved on the previous turn, waiting on a yes (F17). */
    changing?: {
      bankCode: string;
      bankName: string;
      accountNumber: string;
      accountName: string;
      subAccountCode: string | null;
    };
  } = { today: { y: 1970, m: 1, d: 1 } },
): Promise<EffectOutcome> {
  const extra: string[] = [];
  let holdAt: State | undefined;
  let failed: true | undefined;
  /** A bank change resolved this turn, handed to the next one via context. */
  let pendingBankChange: {
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
    subAccountCode: string | null;
  } | undefined;
  // The bank's answer, so the machine's context carries it into the next turn.
  let resolvedName: string | undefined;
  let awaitPayDetails: PendingDoc | undefined;
  let draftId: string | undefined;
  /** Tappable answers for the last line an effect pushed into `extra`. */
  let buttons: ReplyButton[] | undefined;
  let buttonsImage: string | undefined;
  let clearDraft: boolean | undefined;
  let editing: { id: string; number: number } | undefined;
  let flowFell: true | undefined;
  let wroteDoc: PendingDoc | undefined;
  let replayAfter: string | undefined;
  let chat: ChatMemory | undefined;

  for (const effect of effects) {
    // Once something has held the conversation, the effects after it are acting
    // on a premise that no longer holds — and one of them posts a real email.
    if (holdAt) break;

    /*
     * A throw in here used to reach the webhook's catch, which logged it and
     * returned. The user got no reply at all, the conversation was never
     * saved, and their next message met the same question again — which is
     * exactly how a scheduled bank change turned into an endless loop of
     * "Is this the right account?".
     *
     * So a fault is caught where it happens, said out loud, and the
     * conversation is left standing still rather than silently abandoned.
     */
    try {
      switch (effect.type) {
        case "show_help": {
          /*
           * The menu, tappable.
           *
           * Nine rows and nine commands, and each row's id is the command it
           * stands for — so a tap and a typed "/invoice" are the same message
           * by the time anything reads them.
           *
           * The typed menu is still the answer whenever the list cannot go:
           * no phone on the context, or Meta refusing it. Somebody asking what
           * this thing does must never be met with nothing.
           */
          const words = await sendMenu(userId, ctx.phone, effect.fallback, log);
          if (words) extra.push(words);
          break;
        }

        case "resolve_account": {
          // F17: the name comes from the bank, never from the user. It is what
          // they confirm, and what the name check in F26 compares against.
          const bank = await findBank(effect.bankQuery);

          if (!bank) {
            extra.push(
              lines(
                `🤔 I do not recognise ${b(effect.bankQuery)} as a bank.`,
                `Send the bank and account number again — like ${b("GTBank 0123456789")}.`,
              ),
            );
            holdAt = effect.holdAt ?? "onboarding:bank";
            break;
          }

          const resolved = await checkAccount(effect.accountNumber, bank);

          if (!resolved.ok) {
            log.warn({ userId, reason: resolved.reason }, "account resolution failed");
            extra.push(
              resolved.reason === "invalid_details"
                ? lines(
                    `${bank.name} did not recognise ${b(effect.accountNumber)}.`,
                    "Check the number and send it again.",
                  )
                : "I could not reach the bank just now. Send it again in a moment.",
            );
            holdAt = effect.holdAt ?? "onboarding:bank";
            break;
          }

          // Stored pending; it only becomes active once they confirm the name.
          await saveBankAccount(userId, {
            bankCode: bank.code,
            bankName: bank.name,
            accountNumber: effect.accountNumber,
            accountName: resolved.account.accountName,
          });

          resolvedName = resolved.account.accountName;

          // Asking for the email here is how the conversation collects it in
          // one turn instead of two. But when the setup form already has it —
          // which is every time the form was filled and only the bank failed —
          // asking again reads as though nothing they typed was kept.
          extra.push(
            para(
              `🏦 That account is ${b(resolved.account.accountName)} at ${bank.name}.`,
              effect.haveEmail
                ? "Is that you?"
                : lines(
                    `If that is right, ${b("send your email address")} — receipts and invoice copies go there.`,
                    `If it is not, reply ${b("no")}.`,
                  ),
            ),
          );
          if (effect.haveEmail) buttons = VOICE.yesNo("✅ That's me", "❌ Not me");
          break;
        }

        case "create_subaccount": {
          const pending = await getPendingBank(userId);
          if (!pending) {
            log.error({ userId }, "confirmed an account that is not on file");
            extra.push(
              lines(
                "⚠️ Something went wrong saving that account.",
                "Send the bank and number again.",
              ),
            );
            holdAt = "onboarding:bank";
            break;
          }

          /*
           * Confirmed, so it is the account. Nothing to create at a processor
           * any more: a naira invoice is paid straight into it, and the
           * Paystack subaccount a card payment needs is made the first time
           * somebody bills abroad (see paystack-subaccount.ts).
           */
          await activateBankAccount(userId, null);
          log.info({ userId }, "payout account confirmed");
          break;
        }

        // The terms, straight after the bank since 31 October 2026: the email
        // is no longer asked for in between.
        case "ask_consent": {
          if (!(await sendConsentForm(userId, ctx.phone, log))) {
            extra.push(VOICE.confirmedAskConsent);
            buttons = VOICE.consentButtons();
          }
          break;
        }

        case "send_email_link": {
          const sent = await sendEmailLink(userId, effect.email, log);
          if (!effect.quiet) extra.push(linkSentWords(sent));
          break;
        }

        case "email_statement": {
          const period = statementPeriod(ctx.text ?? "", ctx.today, readPeriod);
          const out = await emailStatement(userId, period, ctx.today, log);
          const month = period.label;
          extra.push(
            out.kind === "sent"
              ? para(
                  `📧 ${b(`Your ${month} statement is on its way`)} to ${out.email}.`,
                  "It has every payment, every invoice, your top clients and who still owes you, as a PDF.",
                )
              : out.kind === "no_email"
                ? para(
                    `📧 ${b("What email should it go to?")}`,
                    `Send your email address here. I will send a link to confirm it, then ask for your statement again.`,
                  )
                : para(`⚠️ ${b("I could not make your statement just now.")}`, "Try again in a few minutes."),
          );
          break;
        }

        case "start_identity": {
          if (!identityRequired()) {
            extra.push(para(`🛡️ ${b("No need to verify yet.")}`, "Invoices to clients abroad work as they are."));
            break;
          }
          const status = await identityStatusOf(userId);
          if (status === "verified") {
            extra.push(para(`✅ ${b("You're already verified.")}`, "Clients abroad can pay you by card, with no limits."));
            break;
          }
          await askToVerify(userId, ctx.phone, status, log, extra);
          break;
        }

        case "set_updates": {
          await setUpdates(userId, effect.on);
          extra.push(
            effect.on
              ? `🔔 ${b("You'll get the occasional update from Balans.")} Send ${b("STOP UPDATES")} any time to stop them.`
              : `🔕 ${b("No more updates from Balans.")} Your invoices, receipts and reminders are not affected. Send ${b("START UPDATES")} to get them again.`,
          );
          break;
        }

        case "set_design": {
          const spec = TEMPLATES.find((t) => t.ready && (t.id === effect.name || t.name.toLowerCase() === effect.name));
          if (!spec) {
            extra.push(`I don't have a design called ${b(effect.name)}. Reply ${b("designs")} to see them all.`);
            break;
          }
          if (spec.pro && (await planOf(userId)) !== "pro") {
            extra.push(`${b(spec.name)} is a Pro design. Reply ${b("designs")} to see the ones on your plan, or ${b("upgrade")} for all of them.`);
            break;
          }
          await db().query(`UPDATE users SET template_id = $2 WHERE id = $1`, [userId, spec.id]);
          // With an unpaid invoice already sent, the saving and the offer to
          // redraw it are one message; without one, just the saving.
          if (!(await offerRedraw(userId, spec.id, log))) extra.push(`🎨 ${b(`Saved: new invoices use ${spec.name}.`)}`);
          break;
        }

        case "redraw_document": {
          const found = await findRedrawable(userId, effect.number);
          if (!found.ok) {
            extra.push(found.line);
            break;
          }
          // Drawn fresh in the design they have now, replacing the stored PDF.
          forgetRecentRender(found.id);
          const pdf = await renderDocumentPdf(found.id, log);
          if (pdf && ctx.phone) {
            const up = await uploadDocument(pdf.bytes, pdf.filename);
            if (up.ok) {
              const sent = await sendDocument(ctx.phone, up.mediaId, pdf.filename, redrawCaption(found));
              if (sent.ok) {
                await recordOutbound(userId, sent.waMessageId, "sent", { kind: "document" });
                log.info({ userId, documentId: found.id }, "invoice redrawn in the current design");
                break;
              }
            }
          }
          extra.push(`I couldn't redraw ${b(`invoice #${found.number}`)} just now. Try again in a minute.`);
          break;
        }

        case "replay_text": {
          // Settings were left for this sentence; answered once the state is saved.
          if (ctx.phone) replayAfter = effect.text;
          break;
        }

        case "remind_now": {
          // The warned reminder for this invoice, made due now and sent.
          const { rows } = await db().query<{ id: string; client: string }>(
            `UPDATE reminders r SET warned_at = now() - interval '1 day'
               FROM documents d JOIN clients c ON c.id = d.client_id
              WHERE r.document_id = d.id AND d.user_id = $1 AND d.number = $2
                AND d.type IN ('invoice', 'payment_request') AND r.status = 'warned'
              RETURNING d.id, c.name AS client`,
            [userId, effect.number],
          );
          const doc = rows[0];
          if (!doc) {
            extra.push(`There's no reminder waiting for ${b(`invoice #${effect.number}`)}. It may be paid, or already sent.`);
            break;
          }
          if (withinQuietHours()) {
            extra.push(`🌙 It's late, so I'll remind ${b(doc.client)} first thing tomorrow, at 8am.`);
            break;
          }
          const n = await sendDueReminders(ctx.today, log, 5, doc.id);
          extra.push(
            n
              ? `📨 ${b(`${doc.client} has been reminded`)} about invoice #${effect.number}.`
              : `I couldn't reach ${b(doc.client)} just now. I'll try again within the hour.`,
          );
          break;
        }

        case "repeat_invoice": {
          const again = await lastInvoiceAgain(userId, effect.client, ctx.today);
          if (!again.ok) {
            extra.push(again.line);
            break;
          }
          const drafted = await runEffects([{ type: "save_draft", doc: again.doc }], userId, businessName, log, ctx);
          if (drafted.draftId) {
            extra.push(
              `🔁 ${b(`Same as last time for ${again.doc.clientName}`)}, dated today. Tell me anything to change, or send it.`,
              ...drafted.lines,
            );
            draftId = drafted.draftId;
            wroteDoc = again.doc;
            buttons = drafted.buttons;
            buttonsImage = drafted.buttonsImage;
            holdAt = "awaiting_confirm";
            break;
          }
          extra.push(...drafted.lines);
          if (drafted.holdAt) holdAt = drafted.holdAt;
          break;
        }

        case "set_weekly_owed": {
          await setWeeklyOwed(userId, effect.on);
          extra.push(
            effect.on
              ? `📅 ${b("Weekly updates are on.")} On Mondays I'll tell you who still owes you. Send ${b("STOP WEEKLY")} to stop them.`
              : `🔕 ${b("No more Monday updates.")} Reply ${b("who owes me")} any time to see it. Send ${b("START WEEKLY")} to get them again.`,
          );
          break;
        }

        case "accept_terms": {
          const ok = await acceptNextTerms(userId);
          extra.push(
            ok
              ? `✅ ${b(`Thank you. You've accepted version ${NEXT_CONSENT.version}`)} of our terms and privacy notice${nextConsentInForce() ? "" : `, which takes effect on ${NEXT_CONSENT.from}`}. That includes your data being processed outside Nigeria.`
              : "Finish setting up first, then you can accept the terms.",
          );
          break;
        }

        case "offer_example": {
          if (ctx.phone) await offerExample(userId, ctx.phone, log);
          break;
        }

        case "send_example": {
          if (!ctx.phone) break;
          const sample = await renderSamplePdf(userId, ctx.today).catch((err: unknown) => {
            log.error({ err, userId }, "could not draw the example invoice");
            return null;
          });
          const up = sample ? await uploadDocument(sample.bytes, sample.filename) : null;
          const sent = up?.ok
            ? await sendButtons(ctx.phone, {
                body: EXAMPLE_CAPTION,
                buttons: [CREATE_INVOICE_BUTTON],
                headerDocument: { id: up.mediaId, filename: sample!.filename },
              })
            : null;
          if (sent?.ok) {
            await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
          } else {
            extra.push(VOICE.done);
          }
          break;
        }

        case "offer_branding": {
          if (ctx.phone) await offerBranding(userId, ctx.phone, "setup", log);
          break;
        }

        case "confirm_business_name": {
          await confirmBusinessName(userId);
          const { rows } = await db().query<{ business_name: string | null }>(
            `SELECT business_name FROM users WHERE id = $1`,
            [userId],
          );
          const name = rows[0]?.business_name;
          extra.push(name ? `✅ Thanks. ${b(name)} stays on your invoices.` : "✅ Thanks.");
          break;
        }

        case "send_flow": {
          /*
           * The plan limit, asked before the form opens.
           *
           * Only for the three document forms. Onboarding and business details
           * are not documents and have no limit to hit — checking them would
           * lock somebody out of finishing their own setup.
           *
           * Before the `flowId` lookup as well, so the words-only fallback
           * below does not invite a document that cannot be created either.
           */
          if (effect.key === "invoice" || effect.key === "quote" || effect.key === "request") {
            const gate = await limitCard(userId, ctx.phone, log);
            if (gate.stop) {
              if (gate.words) extra.push(gate.words);
              holdAt = "idle";
              break;
            }
          }

          const id = await flowId(effect.key);

          /*
           * No published flow means no form. That is a configuration state,
           * not a user's problem: fall back to the typed questions, which are
           * still there and still work.
           *
           * It is also the state this account is in until the business is
           * verified — Meta refuses to publish a Flow before then — so this
           * branch is the live path today, not a theoretical one.
           */
          if (!id) {
            log.warn({ userId, key: effect.key }, "no published flow, asking in words");
            flowFell = true;
            extra.push(effect.fallback?.line ?? VOICE.setupByHand);
            holdAt =
              effect.fallback?.holdAt ??
              (effect.key === "onboarding" ? "onboarding:business_name" : "idle");
            break;
          }

          if (!ctx.phone) {
            log.error({ userId }, "no phone on the effect context, cannot send a flow");
            flowFell = true;
            extra.push(effect.fallback?.line ?? VOICE.setupByHand);
            holdAt = effect.fallback?.holdAt ?? "onboarding:business_name";
            break;
          }

          // The document forms pick their own, by how many items the
          // draft has. Everything else opens where it always does.
          let screen: string = effect.screen ?? FLOW_SCREEN[effect.key];
          // The invoice form carries its starting values on the effect;
          // business details are read here because only this side has a
          // database.
          let data = await openedForPlan(
            userId,
            effect.data ??
              (effect.key === "business_details"
                ? await detailsFor(userId)
                : effect.key === "invoice" || effect.key === "quote" || effect.key === "request"
                  ? blankForm(effect.key, ctx.today).data
                  : undefined),
          );
          /*
           * A new invoice or quote from somebody who has billed before opens
           * on their saved clients, to tap (2 November 2026). The key goes
           * only to that screen: every other screen is handed exactly the
           * keys it declares, and `clients` is not one of them.
           */
          if ((effect.key === "invoice" || effect.key === "quote") && screen === FRESH_WHO && data) {
            const clients = await recentClients(userId);
            if (clients.length) {
              screen = CLIENTS_SCREEN;
              data = { ...data, clients };
            }
          }

          const sent = await sendFlow(ctx.phone, {
            body: effect.body,
            cta: effect.cta,
            headerImage: effect.image,
            flowId: id,
            // Ties the submission back to this person. Read on the way in, and
            // never trusted for anything the sender could have chosen.
            token: `${effect.key}:${userId}${effect.tokenTail ? `:${effect.tokenTail}` : ""}`,
            screen,
            data,
            // A draft flow opens for anyone with developer access to the app,
            // which is how this is tested before verification comes through.
            draft: env.WA_FLOWS_DRAFT === "true",
          });

          if (sent.ok) {
            await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
          } else {
            log.error({ userId, key: effect.key, reason: sent.reason }, "flow send failed");
            flowFell = true;
            extra.push(effect.fallback?.line ?? VOICE.setupByHand);
            holdAt =
              effect.fallback?.holdAt ??
              (effect.key === "onboarding" ? "onboarding:business_name" : "idle");
          }
          break;
        }

        case "send_email_code": {
          await setEmail(userId, effect.email);
          const issued = await issueCode(userId, "email_verify", effect.email);

          if (!issued.ok) {
            extra.push(
              lines(
                "🛑 That is a lot of codes in a short time.",
                `Wait ${b(`${issued.retryAfterMinutes} minutes`)} and reply ${b("resend")}.`,
              ),
            );
            holdAt = "onboarding:verify_email";
            break;
          }

          const sent = await sendEmail(
            { to: effect.email, ...verificationEmail(issued.code, businessName) },
            log,
          );

          if (!sent.ok) {
            log.error({ userId, reason: sent.reason }, "could not send the verification code");
            extra.push(
              lines(
                `✉️ That email would not send — check the address.`,
                `Or reply ${b("change")} to use another one.`,
              ),
            );
            holdAt = "onboarding:verify_email";
            break;
          }

          // Without a provider the code only reached the server log, so say so
          // rather than leaving someone waiting on an email that is not coming.
          if (!sent.delivered) {
            extra.push(
              "Email sending is not connected on this environment yet, so the code is in the server log.",
            );
          }
          break;
        }

        case "verify_email_code": {
          const check = await checkCode(userId, "email_verify", effect.email, effect.code);

          if (check.ok) {
            await markEmailVerified(userId, effect.email);
            // The machine moved to consent but has nothing to say about it: only
            // this branch knows the code was right. Without this the flow ends in
            // silence at the last step.
            /*
             * The terms, in a form rather than as two links.
             *
             * Nobody opens a legal page on their phone in the middle of
             * signing up, so the links version meant people agreeing to
             * something they had not seen \u2014 the situation consent exists to
             * avoid. The form says the five things that actually affect them
             * and keeps the documents one tap away.
             *
             * The fallback is the old message and button, which still has to
             * work: until the business is verified Meta will not publish a
             * Flow, and somebody cannot be left unable to finish signing up
             * because of that.
             */
            if (!(await sendConsentForm(userId, ctx.phone, log))) {
              extra.push(VOICE.confirmedAskConsent);
              buttons = VOICE.consentButtons();
            }
            break;
          }

          // Hold the conversation where it was; the machine had hoped to move on.
          holdAt = "onboarding:verify_email";
          switch (check.reason) {
            case "expired":
              extra.push(`⌛ ${b("That code has expired.")}`);
              break;
            case "too_many_attempts":
              extra.push(`🛑 ${b("Too many tries on that code.")}`);
              break;
            case "no_code":
              extra.push(`🤔 ${b("I have no code waiting for that address.")}`);
              break;
            default:
              extra.push(
                check.left
                  ? lines(
                      `❌ ${b("That code is not right.")}`,
                      `${check.left} ${check.left === 1 ? "try" : "tries"} left.`,
                    )
                  : `❌ ${b("That code is not right.")}`,
              );
          }
          // Every branch here is a dead end without a way out, and the way out
          // is the same two taps in all of them.
          buttons = VOICE.codeButtons();
          break;
        }

        case "record_consent":
          sendWelcome(userId, await recordConsent(userId, effect.version), log);
          log.info({ userId, version: effect.version }, "consent recorded");
          break;

        case "offer_branding":
          if (ctx.phone) await offerBranding(userId, ctx.phone, "setup", log);
          break;

        /* -- Documents (F6) ------------------------------------------------- */

        case "save_draft": {
          /*
           * VAT outside Nigeria (3 November 2026): the 7.5% Balans adds is
           * Nigeria's, and the UK's is 20%, Ghana's 15%. The form hides it
           * abroad; asked for in words, it is left off and said why.
           */
          const vatAbroad = effect.doc.vatPercent != null && Boolean(abroadCurrencyFor(ctx.phone));
          const doc = vatAbroad ? { ...effect.doc, vatPercent: null } : effect.doc;
          if (vatAbroad) {
            extra.push(i("I left VAT off: the 7.5% I can add is Nigeria's rate. Add your own tax as an item if you need it."));
          }

          /*
           * F6: plan limits, checked again.
           *
           * The form path is already stopped before it opens, but a typed
           * invoice never passes through `send_flow` and arrives straight
           * here. This is also the last point at which refusing costs the
           * user nothing: drafting something and refusing to send it
           * afterwards would be worse, because by then they have read and
           * approved it.
           */
          /*
           * What the invoice is worth, checked here for the same reason as
           * the limit above: this is the last point at which refusing costs
           * the user nothing, and it is the one place a form, a sentence and
           * a correction all arrive at.
           *
           * On the total rather than on a line. A ₦500 delivery charge inside
           * a ₦50,000 invoice is a real item, and refusing it would be
           * refusing arithmetic that is perfectly correct.
           */
          const totalKobo = totalsFor(doc.lines, doc.vatPercent ?? null).totalKobo;
          const worth = invoiceableKobo(totalKobo);
          if (worth) {
            extra.push(
              worth === "small" ? VOICE.amountTooSmall(totalKobo) : VOICE.amountTooLarge(totalKobo),
            );
            log.info({ userId, totalKobo, why: worth }, "draft refused on amount");
            holdAt = "idle";
            break;
          }

          /*
           * A change to a sent document is not a new one and uses none of the
           * trial (19 October 2026), so it is not stopped when the three are
           * gone; it keeps the treatment the document already has.
           */
          const gate = ctx.editingId
            ? ({ stop: false, plan: await documentPlan(ctx.editingId) } as const)
            : await limitCard(userId, ctx.phone, log);
          if (gate.stop) {
            if (gate.words) extra.push(gate.words);
            holdAt = "idle";
            break;
          }

          /*
           * The international ceilings (section 10), in the same place and
           * for the same reason as the amount check above: this is the last
           * moment at which refusing costs the user nothing.
           *
           * In the foreign currency's own minor units, never converted. A cap
           * of $1,000 that moved with the naira would be a different cap every
           * morning, and the one number a user could rely on about this
           * feature would be the one that kept changing.
           */
          // Abroad they are paid to their own details, with no card of ours to
          // be charged back, so the cap has nothing to protect.
          const cardAbroad = Boolean(doc.foreign) && !abroadCurrencyFor(ctx.phone);

          /*
           * Who is behind a card payment from abroad (identity/verify.ts),
           * once the provider is set up: verified, and no ceilings; not yet,
           * and the invoice waits for a NIN and a selfie.
           */
          if (cardAbroad && identityRequired()) {
            const id = await identityStatusOf(userId);
            if (id !== "verified") {
              // Kept, so it comes back as a draft the moment they pass.
              await db().query(
                `UPDATE users SET identity_pending_doc = $2, identity_pending_at = now() WHERE id = $1`,
                [userId, JSON.stringify(doc)],
              );
              // Saying it is saved, and what passing gets them: asked for
              // straight after filling in a whole form, a bare "verify"
              // read as though the invoice was gone (2 November 2026).
              await askToVerify(userId, ctx.phone, id, log, extra, {
                client: doc.clientName ?? null,
                amount: doc.foreign ? formatMoney(doc.foreign.amountMinor, doc.foreign.currency) : null,
              });
              holdAt = "idle";
              break;
            }
          }

          const capped = cardAbroad && !identityRequired()
            ? await overForeignCap(userId, doc.foreign!, ctx.today)
            : null;
          if (capped) {
            extra.push(capped);
            log.info({ userId, currency: doc.foreign?.currency }, "foreign invoice over cap");
            holdAt = "idle";
            break;
          }

          /*
           * A client number typed into the chat ("their number is 0803…")
           * only sticks on Pro, where it is used. On Free it is said once and
           * left off, so the draft never claims a "WhatsApp to" it will not do.
           */
          const phoneAllowed = !doc.clientPhone || gate.plan === "pro";
          if (!phoneAllowed) extra.push(clientWhatsAppIsPro());

          // Deposits and milestones are on every plan again (9 October 2026);
          // they were Pro from 29 September.

          /*
           * Their own payment details instead of a link, for an invoice abroad.
           * Asked for with nothing saved, it falls back to the link and says
           * where to add them, rather than sending an invoice with no way to pay.
           */
          let payBy = doc.payBy ?? null;
          /*
           * A naira invoice is paid into their own account, whatever "Paid
           * by" says (9 October 2026): the form cannot hide the box by
           * currency, so a card link or custom details picked on a naira
           * invoice is said back plainly rather than ignored in silence.
           */
          // Their own details are fine in naira too (2 November 2026); only
          // the card link is for other currencies.
          if (!doc.foreign && payBy === "link" && doc.type !== "quote") {
            extra.push(i("Naira invoices are paid by bank transfer to your account. The card link is for invoices in other currencies."));
            payBy = null;
          }
          /*
           * No choice of its own (a typed invoice): their default from
           * settings, settled here so the draft, its card and the page all
           * say the same thing (2 November 2026). It was only settled at
           * send, so the draft showed a card conversion for an invoice going
           * to their own details.
           */
          if (doc.foreign && !payBy) {
            const { rows: def } = await db().query<{ by: string | null }>(`SELECT abroad_pay_by AS by FROM users WHERE id = $1`, [userId]);
            payBy = def[0]?.by === "own" ? "own" : "link";
          }
          // "My bank account" with none added (the form lists it always now).
          if (payBy === "bank" && doc.foreign && !(await accountInForce(userId))) {
            payBy = "link";
            extra.push(
              i(`You have no bank account yet, so this one uses the card link. Send ${b("add bank")} to add one.`),
            );
          }
          if (payBy === "own") {
            const { rows: own } = await db().query<{ d: string | null }>(
              `SELECT payment_details AS d FROM users WHERE id = $1`,
              [userId],
            );
            if (!own[0]?.d?.trim()) {
              // Abroad there is no link or bank to fall back to (3 November
              // 2026): ask how their client pays, and hold the invoice until
              // they say, as the form does.
              if (abroadCurrencyFor(ctx.phone)) {
                extra.push(askPayDetails());
                awaitPayDetails = doc;
                holdAt = "idle";
                break;
              }
              payBy = doc.foreign ? "link" : null;
              extra.push(noOwnDetailsYet(Boolean(doc.foreign)));
            }
          }

          const draft = await createDraft(userId, {
            payBy,
            type: doc.type,
            clientName: doc.clientName ?? "",
            clientEmail: doc.clientEmail ?? null,
            clientPhone: phoneAllowed ? (doc.clientPhone ?? null) : null,
            lines: doc.lines,
            dueDate: doc.dueDate ?? null,
            vatPercent: doc.vatPercent ?? null,
            depositPercent: doc.depositPercent ?? null,
            depositKobo: doc.depositKobo ?? null,
            stageDueDates: doc.stageDueDates ?? null,
            instalments: doc.instalments ?? null,
            passFeesToClient: doc.passFeesToClient ?? false,
            notes: doc.notes ?? null,
            title: doc.title ?? null,
            // The price as agreed and the rate it was converted at, when the
            // invoice was not written in naira. Locked here and never fetched
            // again for this document.
            foreign: doc.foreign ?? null,
          }, ctx.today);
          draftId = draft.id;

          /*
           * The receipt above the words, when it can be drawn.
           *
           * The card itemises the fees, so the summary drops its PS line
           * when one is going out — the same arithmetic drawn and written is
           * one of them too many. Everything else stays in words underneath,
           * because a picture cannot be searched in a chat or read aloud,
           * and because it is what arrives if Chrome is busy or Meta's
           * upload fails.
           */
          const [card, bank] = await Promise.all([
            draftCard(draft, gate.plan, ctx.today, log),
            !draft.foreign && deliveryFor(draft.type, "NGN") === "bank_details" && draft.payBy !== "own"
              ? accountToStamp(userId)
              : null,
          ]);
          extra.push(draftSummary(draft, ctx.today, gate.plan, card === null, bank));
          buttons = draftButtons();
          if (card) buttonsImage = card;
          // The PDF drawn and uploaded while they read this, so "Send it" is
          // quick (3 November 2026). Not for a change to a sent invoice, which
          // keeps its own number, and not for a request, which has no PDF.
          if (!ctx.editingId && draft.type !== "payment_request") prepareDocumentPdf(userId, draft.id, log);

          log.info(
            { userId, draftId: draft.id, totalKobo: draft.totalKobo, card: card !== null },
            "draft saved",
          );
          break;
        }

        /*
         * "Change it" after sending, or "edit invoice 3" (9 October 2026): the
         * sent invoice, opened in the form with everything filled in. Sending
         * the draft it makes goes into the same invoice (see send_document).
         */
        case "edit_sent": {
          /*
           * A change typed about a sent invoice (25 November 2026): which one
           * is the one named, else the card they replied to, else the only
           * one open. Several open and none of those: asked, not guessed.
           */
          let target = effect.number;
          /*
           * "Edit this invoice" in reply to a card (3 December 2026): the one on
           * that card, not the last one sent. A draft's card: it was never
           * sent, so it changes by being told what to change.
           */
          if (!effect.viaText && target === null && ctx.quoted?.doc) {
            const q = ctx.quoted.doc;
            if (q.status === "draft") {
              extra.push(
                lines(
                  `✏️ ${b("That one is still a draft")}, so nothing has gone to your client yet.`,
                  `Tell me what to change, like ${b("make it 400k")} or ${b("change the client to Zenith")}, or tap ${b("Change it")} under it.`,
                ),
              );
              break;
            }
            if (q.type === "invoice" && q.number !== null) target = q.number;
          }
          if (effect.viaText && target === null) {
            const q = ctx.quoted?.doc;
            if (q && q.status !== "draft" && q.type === "invoice" && q.number !== null) target = q.number;
            else {
              const open = await db().query<{ number: number }>(
                `SELECT number FROM documents
                  WHERE user_id = $1 AND type = 'invoice' AND number IS NOT NULL
                    AND status IN ('sent', 'viewed', 'overdue')
                  ORDER BY created_at DESC LIMIT 2`,
                [userId],
              );
              if (open.rows.length === 1) target = open.rows[0]!.number;
              else {
                extra.push(
                  open.rows.length
                    ? `✏️ Which invoice should I change? Reply like ${b(`edit invoice ${open.rows[0]!.number}`)}, then tell me the change.`
                    : "📭 There's no unpaid invoice to change. Paid ones keep what was paid for.",
                );
                break;
              }
            }
          }
          const { rows } = await db().query<{ id: string; number: number; status: string; paid: number }>(
            target === null
              ? `SELECT id, number, status::text, amount_paid_kobo::int AS paid FROM documents
                  WHERE user_id = $1 AND type = 'invoice' AND status <> 'draft'
                  ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 1`
              : `SELECT id, number, status::text, amount_paid_kobo::int AS paid FROM documents
                  WHERE user_id = $1 AND type = 'invoice' AND number = $2 LIMIT 1`,
            target === null ? [userId] : [userId, target],
          );
          const found = rows[0];
          if (!found) {
            if (target === null) {
              extra.push("📭 There is no invoice to change yet.");
              break;
            }
            /*
             * Not an invoice by that number (3 December 2026): "Edit invoice
             * 23" got "I cannot find invoice 23" and they went round in
             * circles. Say what #23 is, if anything, and offer the latest.
             */
            const { rows: other } = await db().query<{ type: string; status: string }>(
              `SELECT type, status::text FROM documents WHERE user_id = $1 AND number = $2 AND type <> 'invoice' LIMIT 1`,
              [userId, target],
            );
            const { rows: latest } = await db().query<{ number: number }>(
              `SELECT number FROM documents WHERE user_id = $1 AND type = 'invoice' AND number IS NOT NULL AND status <> 'draft'
                ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 1`,
              [userId],
            );
            const what = other[0]?.type === "quote" ? "a quote" : other[0]?.type === "payment_request" ? "a payment request" : null;
            extra.push(
              what
                ? lines(
                    `🔍 ${b(`#${target} is ${what}`)}, not an invoice, and only invoices can be changed after sending.`,
                    `Send a new one with the change, then reply ${b(`cancel ${other[0]!.type === "quote" ? "quote" : "invoice"} ${target}`)}.`,
                  )
                : lines(
                    `🔍 I can't find ${b(`invoice #${target}`)}.`,
                    latest[0] ? `Your latest invoice is ${b(`#${latest[0].number}`)}.` : "You have no sent invoices yet.",
                  ),
            );
            if (!what && latest[0] && ctx.phone) buttons = [{ id: `edit invoice ${latest[0].number}`, title: `Edit #${latest[0].number}` }];
            break;
          }
          const shown = String(found.number).padStart(4, "0");
          if (found.status === "cancelled") {
            extra.push(`🚫 Invoice ${shown} was cancelled, so it cannot be changed. Send a new one instead.`);
            break;
          }
          if (found.status === "paid" || found.paid > 0) {
            extra.push(`🔒 Invoice ${shown} has a payment on it, so it cannot be changed. Send a new one for anything extra.`);
            break;
          }
          const sent = await getSentForEdit(userId, found.id);
          if (!sent) {
            extra.push(`🔒 Invoice ${shown} cannot be changed now.`);
            break;
          }
          if (sent.lines.length > EXTRA_ITEMS.length + 1) {
            extra.push(
              lines(
                `✏️ Invoice ${shown} has ${sent.lines.length} lines, more than the form holds (${EXTRA_ITEMS.length + 1}), so it cannot be changed here.`,
                `Send a new one, then reply ${b(`cancel invoice ${found.number}`)} to cancel this.`,
              ),
            );
            break;
          }
          const doc: PendingDoc = {
            type: "invoice",
            clientName: sent.clientName,
            clientEmail: sent.clientEmail,
            clientPhone: sent.clientPhone ?? null,
            lines: sent.lines,
            dueDate: sent.dueDate,
            vatPercent: sent.vatPercent,
            depositPercent: sent.depositPercent,
            depositKobo: sent.depositKobo ?? null,
            instalments: sent.instalments,
            passFeesToClient: sent.passFeesToClient,
            notes: sent.notes,
            title: sent.title ?? null,
            payBy: sent.payBy ?? null,
            ...(sent.foreign ? { foreign: sent.foreign } : {}),
          };
          /*
           * Typed: no form. The invoice as a draft for changing, and their own
           * sentence answered by that draft, which reads "change the title",
           * "make the grip 150k" and the rest, and hands anything harder to
           * the model with the draft attached. One line now; the changed
           * draft follows. Send updates the same invoice.
           */
          if (effect.viaText) {
            // Told it is an edit, so the free-document limit does not count
            // changing an invoice already sent as a new one.
            const drafted = await runEffects([{ type: "save_draft", doc }], userId, businessName, log, {
              ...ctx,
              editingId: found.id,
              editingNumber: found.number,
            });
            if (!drafted.draftId) {
              extra.push(...drafted.lines);
              if (drafted.holdAt) holdAt = drafted.holdAt;
              break;
            }
            extra.push(`✏️ ${b(`Changing invoice ${shown}.`)} Same number, same link: your client sees the new one.`);
            draftId = drafted.draftId;
            wroteDoc = doc;
            holdAt = "awaiting_confirm";
            editing = { id: found.id, number: found.number };
            // The invoice is chosen; "on invoice 2" left in would read as a ₦2 line.
            replayAfter = effect.viaText.replace(/\s*\b(?:on|for|to|in|of)?\s*(?:the\s+)?(?:invoice|inv|quote)\s*#?\d{1,6}\b/gi, " ").replace(/\s+/g, " ").trim();
            log.info({ userId, documentId: found.id }, "sent invoice opened as a draft for a typed change");
            break;
          }

          const form = formValues(doc, ctx.today);
          const inner = await runEffects(
            [
              {
                type: "send_flow",
                key: "invoice",
                body: `✏️ ${b(`Change invoice ${shown}`)} below. When you send it, the same invoice is updated: same number, same link.`,
                cta: "Change the invoice",
                // Only this form can update the invoice; see handleInvoiceForm.
                tokenTail: `edit:${found.id}`,
                ...form,
                fallback: { line: VOICE.changeByHand, holdAt: "idle" },
              } as Effect,
            ],
            userId,
            businessName,
            log,
            ctx,
          );
          /*
           * No form to open: the invoice as a draft instead (13 October 2026).
           *
           * The fallback used to be "What should I change?" with the
           * conversation left idle, so whatever they typed next had no draft
           * to land on and was answered "I only do quotes, invoices and
           * payments". As a draft, a typed change works, "Change it" tries
           * the form again, and Send updates the same invoice.
           */
          if (inner.flowFell) {
            const drafted = await runEffects([{ type: "save_draft", doc }], userId, businessName, log, {
              ...ctx,
              editingId: found.id,
              editingNumber: found.number,
            });
            if (drafted.draftId) {
              extra.push(
                lines(
                  `✏️ ${b(`Invoice ${shown}, ready to change.`)}`,
                  `Tell me what to change — ${b("make it 400k")}, ${b("due next Friday")}, ${b("client is Zenith Homes")}. When you send it, the same invoice is updated: same number, same link.`,
                ),
                ...drafted.lines,
              );
              draftId = drafted.draftId;
              wroteDoc = doc;
              buttons = drafted.buttons;
              buttonsImage = drafted.buttonsImage;
              holdAt = "awaiting_confirm";
              editing = { id: found.id, number: found.number };
              log.info({ userId, documentId: found.id }, "sent invoice opened as a draft for changing");
              break;
            }
            extra.push(...drafted.lines);
            if (drafted.holdAt) holdAt = drafted.holdAt;
            break;
          }
          extra.push(...inner.lines);
          if (inner.holdAt) holdAt = inner.holdAt;
          // Only once the form is out: at the Free limit the card goes instead.
          if (!inner.holdAt) {
            editing = { id: found.id, number: found.number };
            log.info({ userId, documentId: found.id }, "sent invoice opened for changing");
          }
          break;
        }

        case "send_document": {
          // Read it back rather than trusting the conversation: what goes out
          // must be the row the summary was rendered from.
          const draft = await getOpenDraft(userId);
          if (!draft || draft.id !== ctx.draftId) {
            log.warn({ userId, draftId: ctx.draftId }, "nothing to send");
            extra.push("📭 That draft is no longer waiting. Send me the details again.");
            clearDraft = true;
            break;
          }

          /*
           * No bank account yet (31 October 2026): setup can be finished
           * without one. A naira invoice asks once — add it, or send it saying
           * to contact them for payment details. A card invoice abroad does
           * not go at all: the card is paid into that account.
           */
          if (!ctx.editingId) {
            const gate = await bankGate(userId, draft.id, ctx.phone, effect.withoutBank === true);
            if (gate) {
              extra.push(gate.words);
              buttons = gate.buttons;
              holdAt = "awaiting_confirm";
              break;
            }
          }

          // Changing a sent invoice: into the same one, same number and link.
          const confirmed = ctx.editingId
            ? await applyEdit(userId, draft.id, ctx.editingId)
            : await confirmDraft(userId, draft.id);
          if (!confirmed) {
            if (ctx.editingId) {
              extra.push(
                `🔒 ${b(`Invoice ${String(ctx.editingNumber ?? "").padStart(4, "0")} cannot be changed now`)}: it has been paid or cancelled. Send it as a new invoice instead.`,
              );
              clearDraft = true;
              break;
            }
            extra.push("⚠️ I could not send that just now. Try again in a moment.");
            holdAt = "awaiting_confirm";
            break;
          }
          if (ctx.editingId) {
            extra.push(
              `✏️ ${b(`Invoice ${String(confirmed.number).padStart(4, "0")} updated.`)} Same number, same link: your client sees the new version.`,
            );
          }

          clearDraft = true;
          log.info(
            { userId, documentId: confirmed.id, number: confirmed.number, type: confirmed.type },
            "document sent",
          );

          // F21: if the client's email is known, the invoice goes to their
          // inbox too. Not awaited — the user is waiting on their own message,
          // and a slow mail provider must not hold it up.
          void emailDocumentToClient(confirmed.id, log, confirmed.updatedFrom ?? null).then((r) => {
            if (!r.ok && r.why !== "no_client_email") {
              log.error({ documentId: confirmed.id, why: r.why }, "client delivery failed");
            }
          });

          // F6 step 4: one message with the PDF and the link, ready to forward.
          // The caption carries the words, so the file and the message are one
          // bubble rather than two.
          const { forward } = sentMessage(draft, confirmed, env.PUBLIC_BASE_URL, ctx.today);

          /*
           * A payment request has no PDF, and that is the whole of what it is.
           *
           * F8 calls it "a lightweight payable with no PDF". The payment page
           * has always honoured that — it deliberately offers no download for
           * one, because "there is nothing itemised to render, and offering
           * one implies there is". The send path did not, so WhatsApp attached
           * a document the page then refused to hand over, and the file itself
           * was a one-line page carrying a number and a link, which is the
           * paperwork a request exists to skip.
           *
           * So an invoice and a quote arrive as a document to forward, and a
           * request arrives as a message with a link in it. That difference is
           * the reason to have three of them.
           */
          const pdf =
            confirmed.type === "payment_request"
              ? null
              : await renderDocumentPdf(confirmed.id, log);

          /*
           * The design picker, once or twice and then never again.
           *
           * It used to ride on the note as a button, which was free because the
           * note was a message anyway. The note is now in the caption, so this
           * is the only thing that would cost an extra send.
           *
           * "Somebody who has never chosen a design" was the whole gate, and
           * that is not once in the life of an account — it is every invoice
           * they ever send, for anyone who sees the offer and is not
           * interested. From October that is ₦14.50 each time to re-ask a
           * question they have already declined, which on twenty invoices a
           * month is ₦290 of being nagged.
           *
           * So: the first two, and then it stops. Two rather than one because
           * the first invoice is a busy moment and the offer is easy to miss.
           * After that `/design` is the way in, and it is on the menu.
           */
          /*
           * What to do with a quote, as buttons rather than an instruction.
           *
           * A quote is sent expecting an answer that comes days later, and
           * converting it is an action only the sender can take. That used to
           * be a line of text telling them what to type — which they had to
           * remember, and which rode in the caption of a document built to be
           * forwarded, so the client read it too.
           *
           * Its own message because a WhatsApp document cannot carry buttons.
           * That costs a second send and nothing else: the sender opened this
           * window themselves, so it is inside the free service window.
           *
           * Quotes only. An invoice is already out doing its job, and there is
           * nothing here it needs.
           */
          const offerQuoteActions = async (): Promise<void> => {
            if (confirmed.type !== "quote" || !ctx.phone) return;

            const sent = await sendButtons(ctx.phone, {
              body: `Quote ${confirmed.number} is out. Tap when they answer.`,
              buttons: quoteButtons(confirmed.number),
            });

            if (sent.ok) {
              await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
              return;
            }
            log.warn({ userId, reason: sent.reason }, "could not send the quote buttons");
          };

          /*
           * "Mark as paid", on the invoice itself.
           *
           * A naira invoice is paid straight into the sender's bank, so
           * nothing tells us it landed except them. The button sits under the
           * invoice they will come back to when it does, rather than on a
           * second message explaining it; the tap asks before it marks
           * anything (see record_payment), so a stray one changes nothing.
           */
          const toClient = async (): Promise<void> => {
            await tellIfClientWhatsAppFailed(confirmed.id, userId, ctx.phone, log, Boolean(confirmed.updatedFrom));
          };

          // Paid to their own details abroad is the same: only they can tell.
          // And a naira one sent before there was a bank account to put on it.
          const { rows: sentAs } = await db().query<{ no_bank: boolean }>(
            `SELECT currency = 'NGN' AND delivery_type = 'payment_link' AND type <> 'quote' AS no_bank
               FROM documents WHERE id = $1`,
            [confirmed.id],
          );
          const noBank = sentAs[0]?.no_bank === true;
          if (noBank && effect.withoutBank) {
            await db().query(
              `UPDATE users SET sent_without_bank_at = COALESCE(sent_without_bank_at, now()) WHERE id = $1`,
              [userId],
            );
          }
          const markPaid: ReplyButton[] = confirmed.bank || confirmed.ownDetails || noBank
            ? [{ id: `mark invoice ${confirmed.number} as paid`, title: "Mark as paid" }]
            : [];

          /*
           * The bank account, every third invoice sent without one (31
           * October 2026): the question at the first, then a line at the
           * third, sixth and so on. Never more often.
           */
          const bankDue = async (): Promise<string | null> => {
            if (!noBank || ctx.editingId) return null;
            const { rows } = await db().query<{ n: number }>(
              `SELECT count(*)::int AS n FROM documents d JOIN users u ON u.id = d.user_id
                WHERE d.user_id = $1 AND d.currency = 'NGN' AND d.delivery_type = 'payment_link'
                  AND d.type IN ('invoice', 'payment_request') AND d.status <> 'draft'
                  AND u.sent_without_bank_at IS NOT NULL AND d.sent_at >= u.sent_without_bank_at`,
              [userId],
            );
            const n = rows[0]?.n ?? 0;
            return n > 0 && n % 3 === 0
              ? `🏦 ${b("Add your bank account")} so clients can pay you straight from the invoice. Send ${b("add bank")}.`
              : null;
          };

          /*
           * Everything after the invoice, in one message (2 November 2026).
           *
           * It was up to four: the invoice, then the logo, then the free
           * documents with a Pro line, then the email, each its own buzz, so
           * the moment somebody sent their first invoice ended on chores and
           * the invoice scrolled away. Now the invoice, then this: what
           * happened, where the free documents stand in a quiet line, and
           * the asks as buttons they can ignore. The bank reminder rides in
           * the same message on the turns it is due. The Pro line about late
           * payers moved to when a client is actually reminded (overdue.ts).
           */
          const followUp = async (): Promise<void> => {
            if (!ctx.phone || ctx.editingId || confirmed.updatedFrom) return;
            const extraLines: string[] = [];
            const asks: ReplyButton[] = [];

            const t = await trialOf(userId);
            if (!t.paid) {
              const last = t.used >= t.allowance;
              if (last) {
                const year = await proPriceFor(userId, log, "year");
                extraLines.push(trialSentLine(t, { perMonth: year ? perMonthOf(year) : null, year: year?.label ?? null }));
                asks.push({ id: "upgrade", title: "Get Pro" });
              } else {
                extraLines.push(i(`${Math.min(t.used, t.allowance)} of your ${t.allowance} free documents used.`));
              }
            }

            const ever = await documentsEverSent(userId);
            const { rows: me } = await db().query<{ verified: boolean; logo: boolean }>(
              `SELECT email_verified_at IS NOT NULL AS verified, logo_url IS NOT NULL AS logo FROM users WHERE id = $1`,
              [userId],
            );
            if (!me[0]?.verified && (ever === 1 || ever === 3)) asks.unshift({ id: "add my email", title: "Add my email" });
            if (!me[0]?.logo && ever === 1 && asks.length < 3) asks.splice(1, 0, { id: "add my logo", title: "Add my logo" });

            const bankLine = await bankDue();
            if (bankLine) extraLines.push(bankLine);

            if (!extraLines.length && !asks.length) return;
            const { rows: who } = await db().query<{ client: string }>(
              `SELECT c.name AS client FROM documents d JOIN clients c ON c.id = d.client_id WHERE d.id = $1`,
              [confirmed.id],
            );
            const what = confirmed.type === "quote" ? "Quote" : confirmed.type === "payment_request" ? "Request" : "Invoice";
            const body = para(`✅ ${b(`${what} sent${who[0]?.client ? ` to ${who[0].client}` : ""}`)}`, ...extraLines);
            const out = asks.length
              ? await sendButtons(ctx.phone, { body, buttons: asks.slice(0, 3) })
              : await sendText(ctx.phone, body);
            if (out.ok) {
              await recordOutbound(userId, out.waMessageId, "sent", { kind: asks.length ? "interactive" : "text" });
              return;
            }
            log.warn({ userId, reason: out.reason }, "could not send the follow-up after sending");
            extra.push(body);
          };

          /*
           * Updates from Balans, asked once (3 November 2026): an announcement
           * goes only to somebody who said yes. Never on the first invoice,
           * which has its own follow-up, nor beside the design offer, so a
           * send carries one extra message at most. See broadcast/announce.ts.
           */
          const askUpdates = async (): Promise<void> => {
            if (!ctx.phone || ctx.editingId || confirmed.updatedFrom) return;
            const ever = await documentsEverSent(userId);
            if (ever < 2) return;
            if (ever <= DESIGN_OFFER_LIMIT && !(await hasChosenTemplate(userId))) return;
            if (!(await claimUpdatesQuestion(userId))) return;
            const out = await sendButtons(ctx.phone, { body: UPDATES_QUESTION, buttons: [...UPDATES_BUTTONS] });
            if (out.ok) await recordOutbound(userId, out.waMessageId, "sent", { kind: "interactive" });
          };

          const offerDesigns = async (): Promise<void> => {
            if (!ctx.phone || ctx.editingId || confirmed.updatedFrom) return;
            const ever = await documentsEverSent(userId);
            // The first one asks for the logo as a button on the follow-up
            // instead (see followUp), not as a message of its own.
            if (ever === 1) return;
            if (await hasChosenTemplate(userId)) return;
            if (ever > DESIGN_OFFER_LIMIT) return;

            const cta = await sendCta(ctx.phone, {
              body: "🎨 Want your invoices to look different? Pick a design.",
              label: "See designs",
              url: await pickerUrlFor(userId, env.PUBLIC_BASE_URL),
              footer: "Takes a moment, and it sticks",
            });

            if (cta.ok) {
              await recordOutbound(userId, cta.waMessageId, "sent", { kind: "interactive" });
              return;
            }
            log.warn({ userId, reason: cta.reason }, "could not send the design button");
          };

          if (pdf && ctx.phone) {
            // Uploaded already if it was prepared while they read the draft.
            const up = pdf.mediaId ? { ok: true as const, mediaId: pdf.mediaId } : await uploadDocument(pdf.bytes, pdf.filename);
            if (up.ok) {
              // With the button when there is one; a plain document if Meta
              // will not take that, since the invoice matters more than the tap.
              const withButton = markPaid.length
                ? await sendButtons(ctx.phone, {
                    body: forward,
                    buttons: markPaid,
                    headerDocument: { id: up.mediaId, filename: pdf.filename },
                  })
                : null;
              if (withButton && !withButton.ok) {
                log.warn({ userId, reason: withButton.reason }, "could not send the invoice with its button");
              }
              const sent = withButton?.ok
                ? withButton
                : await sendDocument(ctx.phone, up.mediaId, pdf.filename, forward);
              if (sent.ok) {
                await recordOutbound(userId, sent.waMessageId, "sent", {
                  kind: withButton?.ok ? "interactive" : "document",
                });
                await toClient();
                await offerQuoteActions();
                await followUp();
                await offerDesigns();
                await askUpdates();
                break;
              }
              log.error({ userId, reason: sent.reason }, "could not send the document");
            } else {
              log.error({ userId, reason: up.reason }, "could not upload the document");
            }
          }

          // No renderer, no upload, or a failed send: the link still works, and
          // that is the part that gets them paid.
          extra.push(forward);
          if (markPaid.length) buttons = markPaid;
          await toClient();
          await offerQuoteActions();
          await followUp();
          await offerDesigns();
          await askUpdates();
          break;
        }

        case "discard_draft":
          await discardDraft(userId);
          clearDraft = true;
          break;

        /* -- Not built yet, and said so rather than left silent -------------- */

        case "show_debtors": {
          const owed = await debtors(userId, ctx.today);
          const words = debtorsMessage(owed, ctx.today);

          /*
           * The card, the words, and the way to the detail.
           *
           * The words are never replaced. A picture cannot be searched in a
           * chat, copied or read aloud, Chrome can fail, and Meta can refuse
           * an upload — so every branch below still says the same thing, and
           * the card and the button are additions to it.
           *
           * The button is worth its own message: /owed shows five debts and a
           * total, and the question it always raises next is "which ones, and
           * how late" — which is a page, not another chat message.
           */
          if (ctx.phone && owed.rows.length) {
            const [card, token] = await Promise.all([
              owedCard(userId, owed, ctx.today, log),
              issueSummaryToken(userId),
            ]);

            const sent = await sendCta(ctx.phone, {
              body: words,
              label: "View Summary",
              url: `${env.PUBLIC_BASE_URL}/s/${token}`,
              // No footer. WhatsApp puts it under the last line of the body
              // in the same grey as a timestamp, so "Everything you have
              // invoiced" read as a caption on the figures above it.
              ...(card ? { headerImage: card } : {}),
            });

            if (sent.ok) {
              // Went without its picture: the words and the button arrived,
              // which is the answer, so a warning rather than an error.
              if (sent.imageDropped) log.warn({ userId, reason: sent.imageDropped }, "owed card refused by WhatsApp, sent without it");
              await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
              break;
            }
            log.error({ userId, reason: sent.reason }, "could not send the owed card");
          }

          extra.push(words);
          break;
        }

        /*
         * A question no script answers (14 October 2026). The assistant's
         * buttons are commands, so a tap comes back through the scripted
         * path like anything typed.
         */
        case "chat": {
          const said = await converse({
            userId,
            text: ctx.text ?? "",
            today: ctx.today,
            businessName,
            memory: ctx.chat,
            pending: effect.pending,
          });
          if (said.ok) {
            extra.push(said.reply);
            if (said.buttons.length) buttons = said.buttons;
            chat = said.memory;
            break;
          }
          log.warn({ userId, reason: said.reason }, "assistant did not answer");
          extra.push(
            said.reason === "limit"
              ? para(
                  `🌙 ${b("That is all my answers for today.")}`,
                  `Everything else still works. Reply ${b("help")} for the menu, or ask me again tomorrow.`,
                )
              : effect.fallback,
          );
          break;
        }

        case "show_summary": {
          // The period comes from their words, not the model: a summary that
          // adds up the wrong days is worse than one that asks.
          const period = readPeriod(ctx.text ?? "", ctx.today) ?? defaultPeriod(ctx.today);
          const summary = await summarise(userId, period, ctx.today);
          const words = summaryMessage(summary);

          /*
           * The card and the link, with the words as the body — the same
           * shape as /owed, and never a replacement for the words.
           *
           * The button goes further than the card can: a month is four
           * figures, and the question it raises is how this month compares
           * and who is sitting on the outstanding part. That is a page.
           */
          if (ctx.phone && summary.documents > 0) {
            const [card, token] = await Promise.all([
              periodCard(userId, summary, log),
              issueSummaryToken(userId),
            ]);

            const sent = await sendCta(ctx.phone, {
              body: words,
              label: "View Full Summary",
              url: `${env.PUBLIC_BASE_URL}/s/${token}`,
              // No footer. WhatsApp puts it under the last line of the body
              // in the same grey as a timestamp, so "Everything you have
              // invoiced" read as a caption on the figures above it.
              ...(card ? { headerImage: card } : {}),
            });

            if (sent.ok) {
              // Went without its picture: the words and the button arrived,
              // which is the answer, so a warning rather than an error.
              if (sent.imageDropped) log.warn({ userId, reason: sent.imageDropped }, "summary card refused by WhatsApp, sent without it");
              await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
              break;
            }
            log.error({ userId, reason: sent.reason }, "could not send the summary card");
          }

          extra.push(words);
          break;
        }

        case "show_signature": {
          // A button, like the design picker: the page is the whole point.
          const url = signatureUrl(await issueSignatureToken(userId));
          const body = lines(
            `✍️ ${b("Your signature")}`,
            "Draw it with your finger, or type your name and pick a style. It goes above your business name on your invoices and quotes.",
          );
          if (ctx.phone) {
            const sent = await sendCta(ctx.phone, { body, label: "Add signature", url, footer: "The link works for a day" });
            if (sent.ok) {
              await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
              break;
            }
            log.error({ userId, reason: sent.reason }, "could not send the signature link");
          }
          extra.push(`${body}\n\n${url}`);
          break;
        }

        case "remove_signature": {
          await clearSignature(userId);
          extra.push(
            lines(
              `🧽 ${b("Signature removed.")}`,
              `Your documents go out without the signature line now. Reply ${b("signature")} any time to add one.`,
            ),
          );
          break;
        }

        case "remove_logo": {
        await clearLogo(userId);
        extra.push(
          lines(
            `🧽 ${b("Logo removed.")}`,
            "Your invoices go out without it from now on. Send an image any time to put one back.",
          ),
        );
        break;
      }

      case "show_designs": {
          // A button rather than a pasted URL: the picker is the whole point,
          // and it should be one tap from the words describing it.
          if (ctx.phone) {
            const sent = await sendCta(ctx.phone, {
              body: VOICE.designs,
              label: "See designs",
              url: await pickerUrlFor(userId, env.PUBLIC_BASE_URL),
              footer: "Your current one is marked",
            });
            if (sent.ok) {
              await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
              break;
            }
            log.error({ userId, reason: sent.reason }, "could not send the design link");
          }

          extra.push(`${VOICE.designs}

  ${await pickerUrlFor(userId, env.PUBLIC_BASE_URL)}`);
          break;
        }

        case "show_settings": {
          // Every row says what that setting is now, so they are all read
          // together rather than one query per row.
          const [account, pending, prefs, plan] = await Promise.all([
            accountInForce(userId),
            pendingChange(userId),
            db().query<{
              default_due_days: number | null;
              template_id: string | null;
              invoice_number_start: number;
              business_name: string | null;
              logo_url: string | null;
              signature_url: string | null;
            }>(
              /*
               * The name comes from here, not from the conversation.
               *
               * It used to be read off `context.businessName`, which is only
               * ever set by changing the name in that same chat. Everybody who
               * set theirs during onboarding \u2014 which is everybody \u2014 opened
               * settings to be told "Business name: Not set yet" about a name
               * printed on all of their invoices.
               */
              `SELECT default_due_days, template_id, invoice_number_start,
                      business_name, logo_url, signature_url
                 FROM users WHERE id = $1`,
              [userId],
            ),
            planOf(userId),
          ]);

          const p = prefs.rows[0];
          const design = TEMPLATES.find((t) => t.id === p?.template_id);

          /*
           * The settings page (http/routes/settings-page.ts): everything on one
           * screen inside WhatsApp — business, brand, invoices, signature,
           * design, payout account and plan — opened by one button. The list
           * below is what it used to be, kept for when the button cannot send.
           */
          if (ctx.phone) {
            const page = await sendCta(ctx.phone, {
              body: para(
                `⚙️ ${b(p?.business_name ?? businessName ?? "Your settings")}`,
                lines(
                  account
                    ? `Paid into ${account.accountName}, ${account.bankName} ••${account.last4}`
                    : abroadCurrencyFor(ctx.phone)
                      ? "Clients pay you directly, by the details in settings"
                      : "No payout account yet",
                  `${design?.name ?? "Classic"} design · ${plan === "pro" ? "Pro" : "Free"} plan`,
                ),
                "Tap below to change your details, logo and colours, invoices, signature or payout account.",
              ),
              label: "Open settings",
              url: await settingsUrlFor(userId),
              footer: "The link works for 24 hours",
            });
            if (page.ok) {
              await recordOutbound(userId, page.waMessageId, "sent", { kind: "interactive" });
              break;
            }
            log.warn({ userId, reason: page.reason }, "settings button failed; sending the list");
          }

          // A tappable list rather than "reply with a number". One tap cannot be
          // mistyped, and it shows what each option does without a wall of text.
          if (ctx.phone) {
            const sent = await sendList(
              ctx.phone,
              settingsList({
                businessName: p?.business_name ?? businessName,
                account,
                pending,
                dueDays: p?.default_due_days ?? defaults.behaviour.defaultDueDays,
                designName: design?.name ?? null,
                invoiceStart: p?.invoice_number_start ?? 1,
                // F21: the logo is a Pro feature, so the row only exists for
                // somebody who can use it.
                logo: plan === "pro" ? { set: Boolean(p?.logo_url) } : null,
                signature: Boolean(p?.signature_url),
              }),
            );
            if (sent.ok) {
              await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
              break;
            }
            log.error({ userId, reason: sent.reason }, "settings list failed; falling back to text");
          }

          extra.push(settingsMenu({ businessName: p?.business_name ?? businessName, account, pending }));
          break;
        }

        /* -- Settings (F17) ------------------------------------------------- */

        case "set_business_name":
          await setBusinessName(userId, effect.name, true);
          extra.push(`✅ Your business is now ${b(effect.name)}.`);
          log.info({ userId }, "business name changed");
          break;

        case "set_due_days":
          await db().query(`UPDATE users SET default_due_days = $2 WHERE id = $1`, [
            userId,
            effect.days,
          ]);
          extra.push(
            effect.days === 0
              ? `✅ New invoices will be ${b("due on receipt")}.`
              : `✅ New invoices will be due in ${b(`${effect.days} days`)}.`,
          );
          break;

        case "set_invoice_start": {
          await db().query(`UPDATE users SET invoice_number_start = $2 WHERE id = $1`, [
            userId,
            effect.start,
          ]);

          // What it will actually be, not what was asked for. The two differ
          // whenever somebody sets a number below one already issued, and
          // saying "done" over a change that did nothing is how they end up
          // sending it again.
          const { rows } = await db().query<{ next: number }>(
            `SELECT GREATEST(
                      COALESCE(MAX(d.number), 0) + 1,
                      (SELECT u.invoice_number_start FROM users u WHERE u.id = $1)
                    ) AS next
               FROM documents d WHERE d.user_id = $1 AND d.type <> 'sample'`,
            [userId],
          );
          const next = rows[0]?.next ?? effect.start;

          extra.push(
            next === effect.start
              ? `✅ Your next invoice will be ${b(`#${next}`)}.`
              : lines(
                  `✅ Your next invoice will be ${b(`#${next}`)}.`,
                  `Numbers only go forward, and you have already issued past ${b(`#${effect.start}`)}.`,
                ),
          );
          break;
        }

        case "send_bank_change_code": {
          // The code goes to the verified email, which is the factor the phone
          // does not control. Without one there is no second factor at all, and
          // the change simply cannot proceed.
          const { rows } = await db().query<{ email: string | null; verified: boolean }>(
            `SELECT email, email_verified_at IS NOT NULL AS verified FROM users WHERE id = $1`,
            [userId],
          );
          const email = rows[0]?.verified ? rows[0]?.email : null;

          /*
           * No account at all (31 October 2026): setup can be finished without
           * one. There is nothing to protect, so no code: the account is asked
           * for, checked with the bank and confirmed by name, as in setup.
           */
          if (!(await accountInForce(userId))) {
            extra.push(VOICE.askBankToAdd);
            holdAt = "adding_bank";
            break;
          }

          if (!email) {
            extra.push(
              para(
                b("You need a confirmed email before you can change your bank."),
                "It is what we send the security code to.",
                `Send your email here first, like ${b("kemi@gmail.com")}, and tap the link we email you. Then ask again.`,
              ),
            );
            holdAt = "idle";
            break;
          }

          /*
           * The form, when there is one: the new account checked and named on
           * the same screen, the code typed into a box, and a last screen
           * saying when it takes effect. The chat below is the fallback and
           * still has to work — an unpublished Flow must not leave somebody
           * unable to move their money.
           */
          if (await sendPayoutForm(userId, ctx.phone, log)) {
            holdAt = "idle";
            break;
          }

          const issued = await issueCode(userId, "bank_change", email);
          if (!issued.ok) {
            extra.push(
              lines(
                "🛑 That is a lot of codes in a short time.",
                `Wait ${b(`${issued.retryAfterMinutes} minutes`)} and try again.`,
              ),
            );
            holdAt = "idle";
            break;
          }

          const sent = await sendEmail(
            { to: email, ...verificationEmail(issued.code, businessName) },
            log,
          );
          if (!sent.ok) {
            extra.push("⚠️ I could not send that code. Try again in a moment.");
            holdAt = "idle";
            break;
          }

          log.warn({ userId }, "bank change started");
          extra.push(VOICE.askBankChangeCode);
          break;
        }

        case "verify_bank_change_code": {
          const { rows } = await db().query<{ email: string | null }>(
            `SELECT email FROM users WHERE id = $1`,
            [userId],
          );
          const check = await checkCode(userId, "bank_change", rows[0]?.email ?? "", effect.code);

          if (!check.ok) {
            holdAt = "settings:bank_code";
            extra.push(
              check.reason === "expired"
                ? "That code has expired. Reply *change bank* to start again."
                : check.left
                  ? `That code is not right. ${check.left} ${check.left === 1 ? "try" : "tries"} left.`
                  : "That code is not right. Reply *change bank* to start again.",
            );
            break;
          }

          extra.push(VOICE.askNewBank);
          break;
        }

        case "resolve_new_account": {
          const bank = await findBank(effect.bankQuery);
          if (!bank) {
            extra.push(
              lines(
                `🤔 I do not recognise ${b(effect.bankQuery)} as a bank.`,
                `Send it again — like ${b("GTBank 0123456789")}.`,
              ),
            );
            holdAt = "settings:bank_details";
            break;
          }

          const resolved = await checkAccount(effect.accountNumber, bank);
          if (!resolved.ok) {
            extra.push(
              resolved.reason === "invalid_details"
                ? lines(
                    `${bank.name} did not recognise ${b(effect.accountNumber)}.`,
                    "Check the number and send it again.",
                  )
                : "I could not reach the bank just now. Send it again in a moment.",
            );
            holdAt = "settings:bank_details";
            break;
          }

          pendingBankChange = {
            bankCode: bank.code,
            bankName: bank.name,
            accountNumber: effect.accountNumber,
            accountName: resolved.account.accountName,
            // No subaccount to make here: naira is paid straight into the
            // account, and the Paystack one for card payments is made on demand.
            subAccountCode: null,
          };
          resolvedName = resolved.account.accountName;

          extra.push(
            para(
              `🏦 That account is ${b(resolved.account.accountName)} at ${bank.name}.`,
              lines(
                `Move your payouts there?`,
                `Your invoices, including unpaid ones, will show it straight away.`,
              ),
            ),
          );
          buttons = VOICE.yesNo("Move it", "Keep current");
          break;
        }

        case "commit_bank_change": {
          const change = ctx.changing;
          if (!change) {
            extra.push(`⌛ That change has expired. Reply ${b("change bank")} to start again.`);
            break;
          }

          const effectiveAt = await scheduleBankChange(userId, change, log);
          extra.push(bankChangeScheduled(change, effectiveAt));

          // F17 step 3. Not awaited on the reply path, and it cannot fail the
          // change: the alert is a warning, not a gate.
          void raiseSecurityAlert(
            {
              userId,
              what: "your payout bank was changed",
              detail: [
                `New account: ${change.accountName} at ${change.bankName}, ending ${change.accountNumber.slice(-4)}.`,
                `It is in use now, including on invoices that are still unpaid.`,
              ],
              undoHint: "email hello@balans.ng straight away and we will lock your account.",
            },
            log,
          );
          break;
        }

        case "cancel_bank_change":
          await cancelPendingChange(userId);
          break;

        case "delete_account": {
          // F17: cancel open invoices, disconnect payouts, keep the ledger.
          // Anonymising personal data waits for the retention period, so this
          // marks the account closed and hands it to a person rather than
          // deleting rows an auditor may need.
          await tx(async (c) => {
            await c.query(
              `UPDATE documents SET status = 'cancelled', cancelled_at = now()
                WHERE user_id = $1 AND status IN ('draft', 'sent', 'viewed', 'overdue')
                  AND amount_paid_kobo = 0`,
              [userId],
            );
            await c.query(`UPDATE bank_accounts SET status = 'retired' WHERE user_id = $1`, [userId]);
            await c.query(`UPDATE reminders SET status = 'cancelled'
                            WHERE status = 'pending'
                              AND document_id IN (SELECT id FROM documents WHERE user_id = $1)`, [userId]);
            await c.query(`UPDATE users SET status = 'closed', deleted_at = now() WHERE id = $1`, [userId]);
            await c.query(
              `INSERT INTO risk_flags (user_id, kind, detail, status)
               VALUES ($1, 'account_deletion', 'user asked to close their account', 'open')`,
              [userId],
            );
          });
          log.warn({ userId }, "account closed at the user's request");
          extra.push(deletionStarted());
          break;
        }
        case "show_upgrade": {
          const state = await stateOf(userId);
          // Their own price outside Nigeria (billing/price.ts).
          const price = await proPriceFor(userId, log);
          const year = await proPriceFor(userId, log, "year");
          // Nearly up, or in its grace week: "upgrade" is how the reminders
          // say to renew, so it has to offer the button, not a status line.
          if (renewalOpen(state)) {
            if (!(await sendProButton(userId, ctx.phone, proRenewOffer(state, price, year), UPGRADE_CARD, log, price))) {
              extra.push(proPayLink(proRenewOffer(state, price, year), proStartUrl(userId)));
            }
            break;
          }
          if (state.plan === "pro") {
            extra.push(proActive(state));
            break;
          }
          const trial = await trialOf(userId);

          /*
           * The upgrade card, for anybody who asks.
           *
           * Headed "Upgrade to Pro.", which is true whoever is reading it.
           * The other card is headed "Three done. Go unlimited." and belongs
           * only on the message that says they have run out — see the limit
           * card. Swapping the two would tell somebody on their second
           * invoice that they had finished five.
           */
          /*
           * One message: the card, the offer, and "Pay ₦3,000" under it,
           * which opens Paystack's checkout in WhatsApp's own browser (see
           * billing/pro-checkout.ts). Card, transfer, USSD, all on one page
           * people already know, instead of an account number to copy.
           */
          // Their own money, for the line that leads the offer (5 November 2026).
          const outcome = await proOutcomeFor(userId, ctx.today);
          if (!(await sendProButton(userId, ctx.phone, proOffer(trial, price, year, outcome), UPGRADE_CARD, log, price))) {
            extra.push(proPayLink(proOffer(trial, price, year, outcome), proStartUrl(userId)));
          }
          /*
           * The email, asked for and not required (31 October 2026). Setup no
           * longer collects one, and the Pro receipt is emailed. Asking before
           * the payment would stand between somebody and paying; one line
           * after the offer does not.
           */
          {
            const { rows } = await db().query<{ verified: boolean }>(
              `SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE id = $1`,
              [userId],
            );
            if (!rows[0]?.verified) {
              extra.push(`📧 Add your email so your Pro receipt reaches you: send it here, like ${b("kemi@gmail.com")}.`);
            }
          }
          break;
        }

        case "start_pro": {
          if (effect.method === "deduct_from_invoice") {
            await openSubscription(userId, "deduct_from_invoice", log);
            extra.push(deductChosen());
            break;
          }

          /*
           * "pay now", typed: the same checkout button, under fewer words.
           * The checkout itself is opened when the button is tapped, so a
           * button tapped tomorrow opens a fresh one rather than a stale one.
           */
          const current = await stateOf(userId);
          // "yearly": a year for ten months' price (9 October 2026).
          const price = await proPriceFor(userId, log, effect.term === "year" ? "year" : "month");
          if (current.plan === "pro" && !renewalOpen(current)) {
            extra.push(proActive(current));
          } else if (!(await sendProButton(userId, ctx.phone, proPayPrompt(price), undefined, log, price))) {
            extra.push(proPayLink(proPayPrompt(price), proStartUrl(userId, price.term)));
          }
          break;
        }
        case "save_logo":
          await handleLogo(userId, effect.mediaId, ctx.phone ?? "", log);
          break;

        case "show_referral":
          extra.push(VOICE.notBuiltYet("Referrals"));
          break;
        case "document_action": {
          let number = effect.number;
          /*
           * No number, but they replied to one of our messages (5 November
           * 2026): the document that message was about. A draft, or nothing
           * at all, means nothing was sent, which is the answer to "did you
           * send it?" and "reverse it" alike.
           */
          let fromQuote = false;
          if (number === null && ctx.quoted?.known && QUOTABLE.has(effect.intent)) {
            const q = ctx.quoted.doc;
            // "Paid" under a card with no sent invoice behind it: not "nothing
            // was sent", which answers a different question; worked out below.
            if ((!q || q.status === "draft" || q.number === null) && effect.intent === "record_payment") {
              // falls through to the only-open-invoice rule
            } else if (!q || q.status === "draft" || q.number === null) {
              extra.push(
                lines(
                  `✅ ${b("Nothing was sent from that message.")}`,
                  `A draft only goes to your client when you tap ${b("Send it")}${q ? "" : ", and drafts you don't send are dropped"}.`,
                ),
              );
              break;
            }
            else {
              number = q.number;
              fromQuote = true;
            }
          }

          /*
           * Still no number, nobody named, and only one invoice open: that is
           * the one (25 November 2026). "I just made some changes on this,
           * send me the invoice" was answered "Which one?" by somebody with a
           * single unpaid invoice. With several open, it still asks.
           */
          if (number === null && !ctx.parsed?.clientName && (effect.intent === "status" || effect.intent === "resend_document" || effect.intent === "record_payment")) {
            const open = await db().query<{ number: number }>(
              `SELECT number FROM documents
                WHERE user_id = $1 AND number IS NOT NULL
                  AND type IN ('invoice', 'quote', 'payment_request')
                  AND status IN ('sent', 'viewed', 'overdue', 'part_paid')
                ORDER BY created_at DESC LIMIT 2`,
              [userId],
            );
            if (open.rows.length === 1) number = open.rows[0]!.number;
          }

          /*
           * "Reverse it" under a sent invoice: asked back, since the number
           * came from the quote and not from them.
           */
          if (fromQuote && effect.intent === "cancel_document" && number !== null) {
            const noun = ctx.quoted?.doc?.type === "quote" ? "quote" : "invoice";
            const ask = `↩️ Cancel ${b(`${noun} #${number}`)}? Its link stops working and your client is not reminded about it again.`;
            const yes = { id: `cancel ${noun} ${number}`, title: "Yes, cancel it" };
            if (ctx.phone) {
              const sent = await sendButtons(ctx.phone, { body: ask, buttons: [yes, { id: "keep invoices", title: "No, keep it" }] });
              if (sent.ok) {
                await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
                break;
              }
            }
            extra.push(lines(ask, `Reply ${b(yes.id)} to confirm.`));
            break;
          }

          /*
           * Asked back first (6 October 2026): stopping reminders means the
           * client is not chased again, and a stray tap should not decide that.
           */
          if (effect.intent === "stop_reminders") {
            const open = await openForReminders(userId, number);
            if (!open.count) {
              extra.push(remindersStoppedMessage(0, number));
              break;
            }
            const ask =
              number === null
                ? `🔕 Stop reminders for ${open.count === 1 ? "your open invoice" : `all ${open.count} open invoices`}? Neither you nor your clients will be reminded about ${open.count === 1 ? "it" : "them"} again.`
                : `🔕 Stop reminders for ${b(`invoice #${number}`)}${open.client ? ` (${open.client})` : ""}? Neither you nor your client will be reminded about it again.`;
            const yesId = number === null ? "yes stop all reminders" : `yes stop reminders ${number}`;
            const noId = number === null ? "keep reminders" : `keep reminders ${number}`;
            if (ctx.phone) {
              const sent = await sendButtons(ctx.phone, {
                body: ask,
                buttons: [
                  { id: yesId, title: "Yes, stop them" },
                  { id: noId, title: "Keep them" },
                ],
              });
              if (sent.ok) {
                await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
                break;
              }
            }
            extra.push(lines(ask, `Reply ${b(yesId)} to confirm.`));
            break;
          }

          if (effect.intent === "confirm_stop_reminders") {
            const stopped = await stopReminders(userId, number);
            extra.push(remindersStoppedMessage(stopped, number));
            break;
          }

          if (effect.intent === "not_paid_yet") {
            // "Not yet" under "says they've paid": the claim is answered, so
            // reminders to the client carry on (jobs/overdue.ts).
            if (number !== null) {
              await db().query(
                `UPDATE documents SET client_paid_claim_at = NULL
                  WHERE user_id = $1 AND number = $2 AND type IN ('invoice', 'payment_request')`,
                [userId, number],
              );
            }
            extra.push(
              lines(
                `👍 Okay. When it is in your bank, send ${b(`mark invoice ${number ?? ""} paid`.replace("  ", " "))}.`,
                "Your client gets a receipt the moment you do.",
              ),
            );
            break;
          }

          if (effect.intent === "keep_reminders") {
            extra.push(
              number === null
                ? "🔔 Okay, reminders stay on."
                : `🔔 Okay, reminders for ${b(`invoice #${number}`)} stay on.`,
            );
            break;
          }

          /*
           * A payment the sender is telling us about (addendum section 5).
           * Asked back first, with the client and the amount, because this is
           * the one command that changes money on their word alone.
           */
          if (effect.intent === "record_payment") {
            if (!number) {
              extra.push(lines(`🤔 ${b("Which invoice?")}`, `Reply like ${b("Zenith paid invoice 16")}.`));
              break;
            }
            const inv = await findPayableByNumber(userId, number);
            if (!inv) { extra.push(notFoundMessage({ number })); break; }
            if (inv.status === "cancelled") {
              extra.push(`Invoice ${number} was cancelled, so there is nothing to mark paid.`);
              break;
            }
            if (inv.owedKobo <= 0 || inv.status === "paid") {
              extra.push(`✅ Invoice ${number} for ${inv.clientName} is already paid in full.`);
              break;
            }
            /*
             * A payment plan with more than one part still open: which came in
             * (9 October 2026). The deposit by transfer, with the balance to
             * come, was otherwise only recordable as the whole invoice paid.
             */
            const open = (await partsFor(inv.id)).filter((p) => p.status !== "paid");
            if (open.length >= 2 && ctx.phone) {
              const next = open[0]!;
              const title = `${next.label} ${formatNaira(next.amountKobo)}`;
              const sent = await sendButtons(ctx.phone, {
                body: lines(
                  `Which payment came in for ${b(`Invoice ${number}`)} (${inv.clientName})?`,
                  ...open.map((p) => `• ${p.label}: ${formatNaira(p.amountKobo)}`),
                ),
                buttons: [
                  { id: `yes mark invoice ${number} part paid`, title: (title.length <= 20 ? title : next.label).slice(0, 20) },
                  { id: `yes mark invoice ${number} paid`, title: "Paid in full" },
                  { id: `leave invoice ${number} unpaid`, title: "No" },
                ],
              });
              if (sent.ok) {
                await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
                break;
              }
            }
            const ask = `Mark ${b(`Invoice ${number}`)} (${inv.clientName}, ${formatNaira(inv.owedKobo)}) as paid by direct transfer?`;
            if (ctx.phone) {
              const sent = await sendButtons(ctx.phone, {
                body: ask,
                buttons: [
                  { id: `yes mark invoice ${number} paid`, title: "Yes, mark paid" },
                  { id: `leave invoice ${number} unpaid`, title: "No" },
                ],
              });
              if (sent.ok) {
                await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
                break;
              }
            }
            extra.push(lines(ask, `Reply ${b(`yes mark invoice ${number} paid`)} to confirm.`));
            break;
          }

          if (effect.intent === "decline_payment") {
            /*
             * The No on an old ask can come after the invoice was paid some
             * other way (9 October 2026), so it says what is true rather
             * than "stays unpaid" about an invoice that is paid.
             */
            const inv = number ? await findPayableByNumber(userId, number) : null;
            if (inv && (inv.owedKobo <= 0 || inv.status === "paid")) {
              extra.push(`✅ Invoice ${number} is already paid in full. Nothing changed.`);
              break;
            }
            if (inv?.status === "cancelled") {
              extra.push(`Invoice ${number} was cancelled. Nothing changed.`);
              break;
            }
            extra.push(`Okay — invoice ${number ?? ""} stays unpaid.`.replace("invoice  ", "invoice "));
            break;
          }

          if (effect.intent === "confirm_payment" || effect.intent === "confirm_part_payment") {
            if (!number) { extra.push(notFoundMessage({})); break; }
            const inv = await findPayableByNumber(userId, number);
            if (!inv) { extra.push(notFoundMessage({ number })); break; }
            const done = await recordOfflinePayment(userId, inv.id, {
              nextPart: effect.intent === "confirm_part_payment",
            });
            if (!done.ok) {
              extra.push(
                done.why === "already_paid"
                  ? `✅ Invoice ${number} is already paid in full.`
                  : `Invoice ${number} cannot be marked paid.`,
              );
              break;
            }
            log.info({ userId, documentId: inv.id, paidKobo: done.paidKobo }, "offline payment recorded");

            /*
             * The receipt goes to the client's email, and only there.
             *
             * It used to come back here as a PDF for the sender to forward,
             * which made them the courier for their own paperwork. The client
             * is emailed the paid invoice and the receipt (the same email a
             * transfer through Balans sends). Awaited, so the reply can say
             * where it went.
             */
            // Their email if they gave one; their WhatsApp if only a number.
            const delivered = await deliverPaidToClient(inv.id, log);
            const doneText = lines(
                done.partLabel
                  ? `✅ ${b("Done.")} The ${done.partLabel.toLowerCase()} on Invoice ${number} is marked paid.`
                  : `✅ ${b("Done.")} Invoice ${number} is marked paid.`,
                `${formatNaira(done.paidKobo)} from ${done.clientName}, by direct transfer.`,
                ...(done.owedAfterKobo > 0 ? [`${formatNaira(done.owedAfterKobo)} still to come.`] : []),
                delivered.ok
                  ? delivered.via === "email"
                    ? `📧 Receipt emailed to ${delivered.to}.`
                    : `📱 Receipt sent to ${done.clientName}'s WhatsApp.`
                  : delivered.why === "no_contact"
                    ? i(`${done.clientName} has no email or number on file, so no receipt was sent.`)
                    : delivered.why === "not_approved"
                      ? i("Receipts by WhatsApp start once Meta approves them. The payment is recorded either way.")
                      : i("The receipt did not go through. The payment is recorded either way."),
            );

            /*
             * And the receipt comes back here too (9 October 2026), attached
             * to the confirmation, the way a card payment's does: the sender
             * keeps a copy of what their client was sent. Text alone if the
             * PDF cannot be made or sent.
             */
            /*
             * The moment Balans has just made them money (20 October 2026):
             * one line about Pro when the free documents are nearly or all
             * used, under the confirmation rather than in it.
             */
            const trialNow = await trialOf(userId);
            const proLine = trialNow.paid
              ? null
              : trialNow.left === 0
                ? await proNudgeLine(userId, log).catch(() => null)
                : trialNow.left === 1
                  ? lastFreeLeft(perMonthOf(await proPriceFor(userId, log, "year")))
                  : null;

            const receipt = ctx.phone ? await receiptForDocument(inv.id, log).catch(() => null) : null;
            if (receipt && ctx.phone) {
              const up = await uploadDocument(receipt.bytes, receipt.filename);
              if (up.ok) {
                const sent = await sendDocument(ctx.phone, up.mediaId, receipt.filename, doneText);
                if (sent.ok) {
                  await recordOutbound(userId, sent.waMessageId, "sent", { kind: "document" });
                  if (proLine) extra.push(proLine);
                  break;
                }
              }
            }
            extra.push(doneText);
            if (proLine) extra.push(proLine);
            break;
          }

          /*
           * Several at once (14 October 2026): one question listing what can
           * go and what cannot, with the same two buttons stopping reminders
           * has. Nothing is cancelled here.
           */
          if (effect.intent === "cancel_documents") {
            const ask = cancelManyAsk(await previewCancel(userId, effect.numbers ?? []));
            if (!ask.yesId) { extra.push(ask.body); break; }
            if (ctx.phone) {
              const sent = await sendButtons(ctx.phone, { body: ask.body, buttons: ask.buttons });
              if (sent.ok) {
                await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
                break;
              }
            }
            extra.push(lines(ask.body, `Reply ${b(ask.yesId)} to confirm.`));
            break;
          }

          // The "yes" under that question: each one checked again as it goes,
          // because a payment can land in between.
          if (effect.intent === "confirm_cancel_documents") {
            const done: number[] = [];
            const failed: { number: number; why: string }[] = [];
            for (const n of effect.numbers ?? []) {
              const r = await cancelDocument(userId, n);
              if (r.ok) done.push(n);
              else failed.push({ number: n, why: r.why });
            }
            extra.push(cancelledManyMessage(done, failed));
            break;
          }

          if (effect.intent === "cancel_document") {
            if (!number) { extra.push(notFoundMessage({})); break; }
            const done = await cancelDocument(userId, number);
            extra.push(done.ok ? cancelledMessage(done.value) : cannotCancelMessage(number, done.why));
            break;
          }

          if (effect.intent === "resend_document") {
            if (!number) { extra.push(notFoundMessage({})); break; }
            const found = await findForResend(userId, number);
            if (!found.ok) { extra.push(notFoundMessage({ number })); break; }

            const d = found.value;
            // A sent document always has a token; the type only allows for drafts.
            const link = documentLink(d.type, d.publicToken ?? "");
            const caption = resendMessage(d, link, await bankDetailsOf(d.id));

            // F6: "returns the current PDF and link." The stored one, not a new
            // render — the client must get the document they already have.
            const pdf = await renderDocumentPdf(d.id, log);
            if (pdf && ctx.phone) {
              const up = await uploadDocument(pdf.bytes, pdf.filename);
              if (up.ok) {
                const sent = await sendDocument(ctx.phone, up.mediaId, pdf.filename, caption);
                if (sent.ok) {
                  await recordOutbound(userId, sent.waMessageId, "sent", { kind: "document" });
                  break;
                }
              }
            }
            extra.push(caption);
            break;
          }

          if (effect.intent === "convert_quote") {
            if (!number) { extra.push(notFoundMessage({})); break; }
            const due = addDaysTo(ctx.today, defaults.behaviour.defaultDueDays);
            const done = await convertQuote(userId, number, due);
            if (!done.ok) { extra.push(cannotConvertMessage(number, done.why)); break; }

            extra.push(convertedMessage(done.value));

            /*
             * And then actually send it.
             *
             * Converting wrote an invoice with status 'sent' and sent_at set,
             * and sent nothing. The client never saw it, the user was left to
             * discover that "resend invoice 2" was how to issue their own
             * invoice, and the overdue sweep began counting down on somebody
             * who had never been billed.
             *
             * The same three things a confirmed draft does: the client's
             * inbox, the PDF, and one message to forward.
             */
            const made = await findForResend(userId, done.value.invoiceNumber);
            if (!made.ok) {
              log.error(
                { userId, invoice: done.value.invoiceNumber },
                "converted a quote and could not find the invoice to send",
              );
              break;
            }

            const inv = made.value;
            void emailDocumentToClient(inv.id, log).then((r) => {
              if (!r.ok && r.why !== "no_client_email") {
                log.error({ documentId: inv.id, why: r.why }, "client delivery failed");
              }
            });
            // The invoice a quote became goes where the quote did.
            await tellIfClientWhatsAppFailed(inv.id, userId, ctx.phone, log);

            const link = `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/i/${inv.publicToken}`;
            const forward = convertedForward(
              {
                number: inv.number,
                clientName: inv.clientName,
                totalKobo: inv.totalKobo,
                dueDate: due,
              },
              await partsFor(inv.id),
              link,
              ctx.today,
              done.value.bank,
            );

            const pdf = await renderDocumentPdf(inv.id, log);
            if (pdf && ctx.phone) {
              const up = await uploadDocument(pdf.bytes, pdf.filename);
              if (up.ok) {
                const sent = await sendDocument(ctx.phone, up.mediaId, pdf.filename, forward);
                if (sent.ok) {
                  await recordOutbound(userId, sent.waMessageId, "sent", { kind: "document" });
                  break;
                }
              }
            }

            // No PDF or no upload: the link still works and is the part that
            // matters, so it goes as words rather than not at all.
            extra.push(forward);
            break;
          }

          // Status is the remaining one that works; the rest still say so.
          if (effect.intent !== "status") {
            extra.push(VOICE.notBuiltYet(ACTION_NAMES[effect.intent] ?? "That"));
            break;
          }

          const by = { number, clientName: ctx.parsed?.clientName ?? null };
          if (!by.number && !by.clientName) {
            extra.push(notFoundMessage(by));
            break;
          }

          const found = await findDocument(userId, by);
          extra.push(
            found
              ? statusMessage(found, ctx.today, env.PUBLIC_BASE_URL)
              : notFoundMessage(by),
          );
          break;
        }
      }
    } catch (err) {
      log.error({ err, userId, effect: effect.type }, "effect failed");
      extra.push(
        para(
          `⚠️ ${b("Something went wrong on our side.")}`,
          lines(
            "Nothing was changed. Try again in a moment.",
            `If it keeps happening, email ${b("hello@balans.ng")}.`,
          ),
        ),
      );
      failed = true;
      break;
    }
  }

  if (businessName) {
    // Worth persisting the moment we have it: if someone drops out halfway,
    // we still know who they are.
    await setBusinessName(userId, businessName).catch((e: unknown) =>
      log.error({ err: e, userId }, "could not save business name"),
    );
  }

  return {
    lines: extra,
    holdAt,
    failed,
    resolvedName,
    draftId,
    clearDraft,
    editing,
    pendingBankChange,
    awaitPayDetails,
    buttons,
    buttonsImage,
    flowFell,
    doc: wroteDoc,
    chat,
    ...(replayAfter ? { replay: replayAfter } : {}),
  };
}


/**
 * Someone sent a picture.
 *
 * On Pro it becomes their logo and appears on every invoice from the next one
 * onwards. On Free it is refused with the reason, because silently ignoring a
 * file somebody deliberately sent reads as the product being broken — and
 * because this is the one moment they are actively wanting something Pro gives
 * them.
 */
/**
 * A completed onboarding form.
 *
 * Four answers land together, so the six questions collapse into one exchange.
 * What cannot collapse is the bank check: ten digits and a bank name are not
 * proof of an account, and somebody who mistypes a digit would otherwise be
 * paid into a stranger's account forever. So this writes what it can trust,
 * resolves the account, and asks the one question that has to be asked.
 *
 * Every value is treated as if a person typed it, because a person did.
 */
async function handleOnboardingForm(
  userId: string,
  phone: string,
  fields: Record<string, string>,
  log: FastifyBaseLogger,
): Promise<void> {
  const businessName = (fields.business_name ?? "").trim();
  const email = (fields.email ?? "").trim().toLowerCase();
  const accountNumber = (fields.account_number ?? "").replace(/\D/g, "");

  /*
   * What survives a step that rewrites the whole context.
   *
   * Every save below replaces the context rather than adding to it, which is
   * right for a form: it arrives as a complete set of answers and nothing
   * half-typed should outlive it. One thing has to cross it anyway — the
   * sentence somebody opened with, which is only useful at the far end of
   * setup and would otherwise be dropped by the first of these.
   */
  const { context: had } = await loadConversation(userId);
  const keep = had.opener ? { opener: had.opener } : {};

  // A Paystack code from either dropdown. "Microfinance bank (below)" in the
  // first means the answer is in the second.
  const chosen = (fields.bank ?? "").trim();
  const bankQuery = chosen === MFB_CHOICE ? (fields.mfb_bank ?? "").trim() : chosen;

  if (chosen === MFB_CHOICE && !bankQuery) {
    await saveConversation(userId, "onboarding:bank", { ...keep, ...(email ? { email } : {}) });
    await reply(
      userId,
      phone,
      [para(`🤔 ${b("Which microfinance bank?")}`, VOICE.askBank)],
      log,
    );
    return;
  }

  log.info({ userId, hasName: Boolean(businessName), hasEmail: Boolean(email) }, "onboarding form received");

  if (!businessName || !email || !bankQuery || accountNumber.length !== 10) {
    // The form marks these required, so getting here means something odd.
    // Falling back to the questions is better than guessing at a blank.
    await saveConversation(userId, "onboarding:business_name", keep);
    await reply(userId, phone, [VOICE.setupByHand], log);
    return;
  }

  await setBusinessName(userId, businessName);

  const bank = await findBank(bankQuery);
  if (!bank) {
    await saveConversation(userId, "onboarding:bank", { ...keep, email });
    await reply(
      userId,
      phone,
      [para(`🤔 I could not find ${b(bankQuery)}.`, VOICE.askBank)],
      log,
    );
    return;
  }

  /*
   * Already checked, inside the form, since 26 September 2026: the bank gave
   * the name, the form showed it, and "Yes, that's me" is what closed it. So
   * there is no "Is that you?" left to ask. The name is the one the endpoint
   * kept (see whatsapp/flows/endpoint.ts), never the one in the payload, and
   * only for the bank and number the form finished with.
   */
  const checked = had.flowChecked;
  if (checked && checked.bankCode === bank.code && checked.accountNumber === accountNumber) {
    await saveBankAccount(userId, {
      bankCode: bank.code,
      bankName: bank.name,
      accountNumber,
      accountName: checked.accountName,
    });
    await saveConversation(userId, "onboarding:confirm_account", {
      ...keep,
      email,
      resolvedAccountName: checked.accountName,
    });
    // The same "yes" the "✅ That's me" button sends, through the same path,
    // so what follows (the email code) cannot drift from the typed version.
    await handleInbound(
      { waMessageId: `replay:${userId}`, from: phone, kind: "text", text: "yes", sentAt: new Date(), replay: true },
      log,
    );
    return;
  }

  const resolved = await checkAccount(accountNumber, bank);
  if (!resolved.ok) {
    await saveConversation(userId, "onboarding:bank", { ...keep, email });
    await reply(
      userId,
      phone,
      [
        para(
          resolved.reason === "invalid_details"
            ? `🤔 ${b("That account did not check out.")}`
            : `⏳ ${b("The bank did not answer just now.")}`,
          VOICE.askBank,
        ),
      ],
      log,
    );
    return;
  }

  await saveBankAccount(userId, {
    bankCode: bank.code,
    bankName: bank.name,
    accountNumber,
    accountName: resolved.account.accountName,
  });

  await saveConversation(userId, "onboarding:confirm_account", {
    ...keep,
    email,
    resolvedAccountName: resolved.account.accountName,
  });

  await reply(
    userId,
    phone,
    [
      para(
        `🏦 That account is ${b(resolved.account.accountName)} at ${bank.name}.`,
        "Is that you?",
      ),
    ],
    log,
    VOICE.yesNo("✅ That's me", "❌ Not me"),
  );
}

/**
 * The terms, agreed.
 *
 * The OptIn is required in the form, so a submission that arrives without it
 * is not somebody declining — it is a form that did not do what it says. It
 * falls back to asking rather than recording an agreement nobody gave, which
 * is the one thing this function must never do.
 *
 * What is recorded is the version, not the words. That is what makes it
 * possible to say later which terms a given person accepted.
 */
/** What is owed to them now, and what their invoices usually come to. Never throws. */
async function proOutcomeFor(userId: string, today: Civil): Promise<{ owedKobo: number; typicalKobo: number | null }> {
  try {
    const owed = (await debtors(userId, today)).totalKobo;
    const { rows } = await db().query<{ m: string | null }>(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY total_kobo)::bigint::text AS m
         FROM documents WHERE user_id = $1 AND type = 'invoice' AND status <> 'draft' AND currency = 'NGN'`,
      [userId],
    );
    const m = rows[0]?.m;
    // Rounded to the thousand naira, as people say it.
    const typical = m ? Math.round(Number(m) / 100_000) * 100_000 : null;
    return { owedKobo: owed, typicalKobo: typical || null };
  } catch {
    return { owedKobo: 0, typicalKobo: null };
  }
}

/**
 * Back to the invoice that asked for verification, the moment it passes
 * (20 October 2026): the same draft, with its card and its three buttons,
 * as if it had gone through the first time. Taken off the account as it is
 * read, so it can only come back once, and not at all after a day.
 *
 * True when there was one to bring back, so the caller does not also send
 * its own "you're verified".
 */
export async function resumeAfterVerification(userId: string, phone: string, log: FastifyBaseLogger): Promise<boolean> {
  const { rows } = await db().query<{ doc: PendingDoc | null; fresh: boolean; business_name: string | null }>(
    `WITH was AS (
       SELECT identity_pending_doc AS doc, identity_pending_at > now() - interval '1 day' AS fresh
         FROM users WHERE id = $1 FOR UPDATE
     )
     UPDATE users u SET identity_pending_doc = NULL, identity_pending_at = NULL
       FROM was WHERE u.id = $1
     RETURNING was.doc, was.fresh, u.business_name`,
    [userId],
  );
  const r = rows[0];
  if (!r?.doc || !r.fresh) return false;

  const outcome = await runEffects([{ type: "save_draft", doc: r.doc }], userId, r.business_name ?? undefined, log, {
    today: todayIn(defaults.behaviour.timezone),
    phone,
  });
  await saveConversation(
    userId,
    outcome.holdAt ?? (outcome.draftId ? "awaiting_confirm" : "idle"),
    outcome.draftId ? { doc: r.doc, draftId: outcome.draftId } : {},
  );
  await reply(
    userId,
    phone,
    [`✅ ${b("You're verified.")} Clients abroad can pay you by card with no limits. Here's your invoice:`, ...outcome.lines],
    log,
    outcome.buttons,
    outcome.buttonsImage,
  );
  log.info({ userId, draftId: outcome.draftId ?? null }, "invoice brought back after verification");
  return true;
}

/**
 * The way into identity checks, when a card invoice abroad needs them.
 *
 * One message with one button to the page. When a person is already looking
 * at their details, it says that instead of sending them round again.
 */
async function askToVerify(
  userId: string,
  phone: string | undefined,
  status: IdentityStatus,
  log: FastifyBaseLogger,
  extra: string[],
  /** The invoice that asked, kept and brought back after (identity_pending_doc). */
  saved: { client: string | null; amount: string | null } | null = null,
): Promise<void> {
  if (status === "review") {
    extra.push(
      para(
        `🔎 ${b("We're checking your details.")}`,
        saved ? "Your invoice is saved. A person is looking at your details, and we'll message you here when it can go out." : "A person is looking at them, and we'll message you here when you can invoice abroad.",
      ),
    );
    return;
  }
  const what = saved ? [saved.amount, "invoice", saved.client ? `for ${saved.client}` : null].filter(Boolean).join(" ") : null;
  const body = saved
    ? para(
        `🛡️ ${b("One quick step before this invoice goes out")}`,
        `Your ${what} is saved.`,
        "Verify once with your NIN and a selfie, about a minute, and it comes straight back here ready to send.",
        "After that, clients abroad can pay you by card, in dollars, pounds or euros, with no limits.",
      )
    : para(
        `🛡️ ${b("Verify once to get paid from abroad")}`,
        "Card payments from clients abroad need your NIN and a quick selfie, once. After that there are no limits.",
        "Naira invoices don't need any of this.",
      );
  if (phone) {
    const sent = await sendCta(phone, { body, label: "Verify now", url: await identityUrl(userId), footer: "Takes about a minute" });
    if (sent.ok) {
      await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
      return;
    }
    log.warn({ userId, reason: sent.reason }, "could not send the verify button");
  }
  extra.push(para(body, `Verify here: ${await identityUrl(userId)}`));
}

/**
 * The Pro line for somebody whose free documents are used (20 October 2026).
 *
 * Their own message opened the 24-hour window, so this costs nothing to send,
 * unlike a template. Claimed in the database before it is said, so it rides
 * along at most once every three days however many turns there are.
 */
async function proNudgeLine(userId: string, log: FastifyBaseLogger): Promise<string | null> {
  const { rows } = await db().query<{ allowance: number }>(
    `UPDATE users u SET pro_nudged_at = now()
      WHERE u.id = $1 AND u.consent_version IS NOT NULL
        AND (u.pro_nudged_at IS NULL OR u.pro_nudged_at < now() - interval '3 days')
        AND NOT balans_paid(u)
        AND balans_trial_used(u.id) >= u.trial_documents
      RETURNING u.trial_documents AS allowance`,
    [userId],
  );
  if (!rows[0]) return null;
  return proNudge(rows[0].allowance, perMonthOf(await proPriceFor(userId, log, "year")));
}

/**
 * Turns that already talk about Pro, or hand over to a form or a card, and
 * should not have the line added under them.
 */
const NO_PRO_NUDGE = new Set(["show_upgrade", "start_pro", "save_draft", "send_flow", "record_consent", "offer_branding"]);

/** The example's words, over the PDF (5 November 2026). */
const EXAMPLE_CAPTION = para(
  `👀 ${b("This is what your client gets.")}`,
  "Your name, your bank account, a link to pay.",
);

const CREATE_INVOICE_BUTTON: ReplyButton = { id: "create invoice", title: "Create invoice" };

/**
 * After setup, the offer of an example (5 November 2026). One message, as
 * the branding link it replaces was, so it costs no more.
 */
async function offerExample(userId: string, phone: string, log: FastifyBaseLogger): Promise<void> {
  const sent = await sendButtons(phone, {
    body: para(`👀 ${b("See what your client gets first.")}`, "One tap: an example invoice in your name. It goes to you, nobody else."),
    buttons: [{ id: "try an example", title: "Try an example" }],
  });
  if (sent.ok) await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
  else log.warn({ userId, reason: sent.reason }, "could not offer the example");
}

/**
 * The invitation to brand their invoices (20 October 2026).
 *
 * Once, straight after setup, and never in the way: setup itself does not ask
 * for a logo, because the first invoice is what hooks somebody and a fifth
 * question before it costs some of them. This comes after the card, as a
 * separate message they can ignore. The point is that by the time the free
 * documents run out, the invoices carry their logo and colour, and keeping
 * that is a reason to pay.
 *
 * "first_send" is the second and last chance: under the first invoice, when
 * it went out with no logo. One message with one button either way, and the
 * button opens settings on the brand tab.
 */
async function offerBranding(
  userId: string,
  phone: string,
  when: "setup" | "first_send",
  log: FastifyBaseLogger,
): Promise<void> {
  const { rows } = await db().query<{ logo: boolean }>(
    `SELECT logo_url IS NOT NULL AS logo FROM users WHERE id = $1`,
    [userId],
  );
  if (rows[0]?.logo) return;
  const sent = await sendCta(phone, {
    body:
      when === "setup"
        ? para(
            `🎨 ${b("Make your invoices look like your business")}`,
            "Add your logo, pick your colour and a design. It takes a minute, and every invoice after that carries them.",
            "Or just send your logo here as a picture.",
          )
        : para(
            `🎨 ${b("That one went out without your logo.")}`,
            "Add it, with your colour and design, before the next one. Or send the logo here as a picture.",
          ),
    // WhatsApp cuts a link button at 20 characters: "Customize my invoices" is 21.
    label: when === "setup" ? "Customize invoices" : "Add my logo",
    url: `${await settingsUrlFor(userId)}#brand`,
  });
  if (sent.ok) {
    await recordOutbound(userId, sent.waMessageId, "sent", { kind: "interactive" });
    return;
  }
  log.warn({ userId, reason: sent.reason }, "could not send the branding button");
}

/**
 * Setup finished inside the form, and the form closed on "Start invoicing".
 *
 * Everything is already done: the endpoint saved the account, checked the
 * code, recorded the terms and put the conversation back to idle (see
 * whatsapp/flows/actions.ts). What is left is the one message the chat still
 * owes — the way into a first invoice, or, for somebody who asked for an
 * invoice before any of this started, that invoice.
 *
 * Checked against the database rather than taken on the form's word. A
 * `done` from somebody who is not actually verified and agreed is a form that
 * did not do what it says, and they get the old path's next question instead
 * of a card promising they are set up.
 */
async function finishSetupFromForm(userId: string, phone: string, log: FastifyBaseLogger): Promise<void> {
  const { rows } = await db().query<{ verified: boolean; agreed: boolean }>(
    `SELECT email_verified_at IS NOT NULL AS verified, consent_version IS NOT NULL AS agreed
       FROM users WHERE id = $1`,
    [userId],
  );
  // Agreeing is what finishes setup. The email has not been part of it since
  // 31 October 2026, so an unconfirmed one is not a setup left unfinished.
  if (!rows[0]?.agreed) {
    log.warn({ userId }, "setup form said done for somebody who is not finished");
    await saveConversation(userId, "onboarding:business_name", {});
    await reply(userId, phone, [VOICE.setupByHand], log);
    return;
  }

  const { context: had } = await loadConversation(userId);
  await saveConversation(userId, "idle", {});

  if (had.opener) {
    await reply(userId, phone, [VOICE.doneNowThat], log);
    await replayOpener(userId, phone, had.opener, log);
    return;
  }

  const outcome = await runEffects(
    [
      {
        type: "send_flow",
        key: "invoice",
        body: VOICE.doneCaption,
        cta: "Create invoice",
        image: SETUP_DONE_CARD,
        fallback: { line: VOICE.done, holdAt: "idle" },
      },
    ],
    userId,
    undefined,
    log,
    { today: todayIn(defaults.behaviour.timezone), phone },
  );
  if (outcome.lines.length) {
    await reply(userId, phone, outcome.lines, log, outcome.buttons, outcome.buttonsImage);
  }
  await offerExample(userId, phone, log);
}

async function handleConsentForm(
  userId: string,
  phone: string,
  fields: Record<string, string>,
  log: FastifyBaseLogger,
): Promise<void> {
  // Read before either branch clears the context: the sentence somebody
  // opened with has been carried the whole way here, and a form that comes
  // back without its agreement is a step in setup rather than the end of it.
  const { context: had } = await loadConversation(userId);
  const keep = had.opener ? { opener: had.opener } : {};

  // An OptIn comes back as the string "true", not a boolean.
  if (fields.agreed !== "true") {
    log.warn({ userId }, "consent form came back without an agreement");
    await saveConversation(userId, "onboarding:consent", keep);
    await reply(userId, phone, [VOICE.confirmedAskConsent], log, VOICE.consentButtons());
    return;
  }

  sendWelcome(userId, await recordConsent(userId, consentVersion()), log);
  log.info({ userId, version: consentVersion() }, "consent recorded");

  await saveConversation(userId, "idle", {});

  /*
   * They asked for something before any of this started.
   *
   * The card below offers a button to create an invoice, which is the wrong
   * thing to hand somebody who asked for one four minutes ago and has been
   * filling in a form ever since. Their own words go through instead, and
   * what comes back is a draft rather than an invitation.
   */
  if (had.opener) {
    await reply(userId, phone, [VOICE.doneNowThat], log);
    await replayOpener(userId, phone, had.opener, log);
    return;
  }

  // The same finish as the typed path: the card, and the way into an invoice.
  const outcome = await runEffects(
    [
      {
        type: "send_flow",
        key: "invoice",
        body: VOICE.doneCaption,
        cta: "Create invoice",
        image: SETUP_DONE_CARD,
        fallback: { line: VOICE.done, holdAt: "idle" },
      },
    ],
    userId,
    undefined,
    log,
    { today: todayIn(defaults.behaviour.timezone), phone },
  );

  if (outcome.lines.length) {
    await reply(userId, phone, outcome.lines, log, outcome.buttons, outcome.buttonsImage);
  }
  await offerExample(userId, phone, log);
}

/**
 * A completed business-details form.
 *
 * Nothing here needs verifying: a name, an address and a tax number are what
 * the user says they are, and they print on an invoice rather than deciding
 * where money goes. The email is the exception — changing it changes where
 * receipts land — so it goes through the same code the settings flow uses
 * rather than being written straight in.
 */
async function handleDetailsForm(
  userId: string,
  phone: string,
  fields: Record<string, string>,
  log: FastifyBaseLogger,
): Promise<void> {
  const businessName = (fields.business_name ?? "").trim();
  const address = (fields.address ?? "").trim();
  const tin = (fields.tin ?? "").trim();
  const email = (fields.email ?? "").trim().toLowerCase();

  if (!businessName) {
    await reply(userId, phone, ["🤔 A business name cannot be empty. Nothing was changed."], log);
    return;
  }

  await setBusinessName(userId, businessName, true);

  /*
   * The starting number is clamped rather than refused.
   *
   * It is one optional field on a form about something else, and rejecting the
   * whole submission over it would throw away a business name and an address
   * somebody had just typed. Out of range it falls back to what is already
   * stored, which for almost everybody is 1.
   *
   * Lowering it is allowed and simply does nothing: allocation takes the
   * greater of this and the next free number, so nothing can repeat.
   */
  const wanted = Number((fields.invoice_start ?? "").toString().replace(/\D/g, ""));
  const invoiceStart =
    Number.isInteger(wanted) && wanted >= 1 && wanted <= 2_000_000_000 ? wanted : null;

  await db().query(
    `UPDATE users
        SET address = NULLIF($2, ''),
            tin = NULLIF($3, ''),
            invoice_number_start = COALESCE($4, invoice_number_start)
      WHERE id = $1`,
    [userId, address, tin, invoiceStart],
  );

  const { rows } = await db().query<{ email: string | null }>(
    `SELECT email FROM users WHERE id = $1`,
    [userId],
  );
  const changedEmail = email && email !== (rows[0]?.email ?? "");

  log.info({ userId, changedEmail }, "business details updated");

  const said = [
    para(
      `✅ ${b("Saved.")}`,
      lines(
        row("Business", businessName),
        address ? row("Address", address) : false,
        tin ? row("TIN", tin) : false,
        invoiceStart && invoiceStart > 1 ? row("Next invoice", `#${invoiceStart}`) : false,
      ),
    ),
  ];

  if (changedEmail) {
    // A new address is not a verified address, and receipts must not start
    // going somewhere nobody has proved they can read.
    await saveConversation(userId, "onboarding:verify_email", { email });
    await setEmail(userId, email);
    const issued = await issueCode(userId, "email_verify", email);
    said.push(
      issued.ok
        ? VOICE.askCode(email)
        : "⏳ I could not send the code just now. Try again in a minute.",
    );
    await reply(userId, phone, said, log, issued.ok ? VOICE.codeButtons() : undefined);
    return;
  }

  await reply(userId, phone, said, log);
}

/**
 * A submitted invoice form becomes an ordinary draft.
 *
 * Everything after this point is the path a typed sentence takes: the same
 * plan limits, the same summary, the same "Send it?" with the same three
 * buttons. The form replaces the reading of the message, and nothing else —
 * F6 still stands, and nothing leaves without the user confirming it.
 *
 * The fields are checked here rather than trusted. A Flow's own validation
 * runs on the client, and what comes back has travelled through it.
 */
async function handleInvoiceForm(
  type: "invoice" | "quote" | "payment_request",
  userId: string,
  phone: string,
  fields: Record<string, string>,
  businessName: string | undefined,
  log: FastifyBaseLogger,
  today: Civil,
  /** The sent invoice this form changes, from its token; null for a new one. */
  editId: string | null = null,
): Promise<void> {
  /*
   * A saved client tapped on the first page (2 November 2026): its id, and
   * nothing typed. Looked up for this user only, so an id from anywhere else
   * finds nothing. Its WhatsApp number is used on Pro only, quietly, since
   * nobody typed it.
   */
  const saved = (fields.client_name ?? "").trim() ? null : await savedClient(userId, fields.client_id);
  const pro = (await planOf(userId)) === "pro";
  const clientName = (fields.client_name ?? "").trim() || saved?.name || "";
  const email = ((fields.client_email ?? "").trim() || saved?.email || "").toLowerCase();
  const phoneTyped = (fields.client_phone ?? "").trim() || (pro ? (saved?.phone ?? "") : "");
  // Anything a WhatsApp number could be, or nothing. A number we cannot use
  // is dropped rather than refusing the invoice; the draft says so below.
  // The box is greyed out on Free, so a number here means Pro — but the plan
  // is checked rather than trusted from what the form sent.
  const phoneAllowed = !phoneTyped || pro;
  const clientPhone = phoneTyped && phoneAllowed ? normalisePhone(phoneTyped) : null;
  const notes = (fields.notes ?? "").trim();
  /*
   * Their own payment details, typed under "My own details" on the form
   * (2 November 2026): saved as theirs, so the invoice and the next one use
   * them. Only with that choice and another currency; empty keeps what is saved.
   */
  const ownTyped = (fields.own_details ?? "").trim().slice(0, 600);
  if (ownTyped && fields.pay_by === "own") {
    await db().query(`UPDATE users SET payment_details = $2 WHERE id = $1`, [userId, ownTyped]);
    log.info({ userId }, "payment details saved from the invoice form");
  }
  const duePhrase = (fields.due_date ?? "").trim();

  // The form holds up to five items, four of them behind checkboxes, so what
  // arrives is sparse. A slot with words but no money stops the form rather
  // than being dropped — see form-lines.ts.
  const items = linesFromForm(fields);

  if (!items.ok) {
    log.warn({ userId, reason: items.reason }, "invoice form was incomplete");
    await reply(
      userId,
      phone,
      [
        items.reason === "half"
          ? para(
              `🤔 ${b(`Item ${items.position} is only half filled in.`)}`,
              items.hasDescription
                ? "It has the work but no amount. Add one, or untick it if you did not mean to bill for it."
                : // An amount, a quantity, or both, and no words: the missing
                  // part is the same either way.
                  "It has nothing saying what it is for.",
            )
          : items.reason === "qty"
            ? para(
                `🤔 ${b(`Item ${items.position} has a quantity I cannot use.`)}`,
                "A number above zero, like 4 or 2.5. Leave it empty to bill the amount once.",
              )
            : para(
                `🤔 ${b("That form came back missing something.")}`,
                "A client, what the work is, and an amount. Try again, or just tell me in a sentence.",
              ),
      ],
      log,
    );
    return;
  }

  // Required in the form, so an empty one means the form was not the thing
  // that sent this. Saying which field rather than "something went wrong"
  // leaves them somewhere they can act.
  if (!clientName) {
    log.warn({ userId }, "invoice form came back with no client");
    await reply(
      userId,
      phone,
      [
        para(
          `🤔 ${b("That form came back without a client.")}`,
          "Who is it for? Try again, or just tell me in a sentence.",
        ),
      ],
      log,
    );
    return;
  }

  // The date is words, on purpose, and the same reader handles it here as in
  // a sentence. A phrase we cannot read is not worth refusing the whole
  // invoice over — the draft goes out without a due date and the user can say
  // "due Friday" to the summary, which already works.
  // The picker sends YYYY-MM-DD; anything else is words from an older form.
  const picked = /^(\d{4})-(\d{2})-(\d{2})$/.exec(duePhrase);
  const resolved = picked
    ? { date: { y: Number(picked[1]), m: Number(picked[2]), d: Number(picked[3]) } }
    : duePhrase
      ? resolveDueDate(duePhrase, today)
      : null;
  if (duePhrase && !resolved) {
    log.info({ userId, duePhrase }, "unreadable due date from the invoice form");
  }

  const { depositPercent, instalments } = splitForPlan(fields.plan);

  const doc: PendingDoc = {
    type,
    clientName,
    clientEmail: email || null,
    clientPhone,
    lines: items.lines,
    dueDate: resolved?.date ?? null,
    // An OptIn comes back as the string "true", not a boolean.
    vatPercent: fields.vat === "true" ? VAT_PERCENT : null,
    depositPercent,
    instalments,
    // Not asked: the form has no fee box.
    passFeesToClient: false,
    notes: notes || null,
    title: (fields.title ?? "").trim().slice(0, 120) || null,
    // Abroad only: their own details or a Balans link. Empty is their default.
    // Only for another currency: the box is hidden on a naira invoice and
    // whatever it carried there means nothing.
    // Naira offers their bank or their own details; other currencies add the
    // card link (2 November 2026).
    payBy:
      fields.pay_by === "own" || fields.pay_by === "bank" || (fields.pay_by === "link" && fields.currency && fields.currency !== "NGN")
        ? fields.pay_by
        : null,
  };

  /*
   * The form's own currency, and the gates that go with it.
   *
   * This path does not go through the machine, so none of the guards written
   * for a typed sentence run here — not the currency reader, not the Pro
   * check, not the rate. Without this a Pro user could pick "US Dollar" on
   * the form and get a naira invoice for the same digits, silently, which is
   * the exact failure the whole of section 5 exists to prevent, arriving
   * through the one door nobody was watching.
   *
   * The amounts in `items.lines` are already in the form's currency — the
   * form collects digits and `linesFromForm` reads them as minor units — so
   * `repriced` is the same seam it is for a sentence: above it a figure is in
   * whatever was chosen, below it everything is kobo.
   */
  /*
   * An empty currency box means "unchanged", not "naira".
   *
   * Meta refuses `init-value` on a Dropdown outright, so the only way to
   * pre-select one is the Form's `init-values` — which validates, but which
   * nothing has yet proved *pre-selects* on a real phone. If it does not,
   * somebody reopening a $500 draft to fix a typo gets an empty box, taps
   * Next, and the form says naira: a $500 invoice becomes a ₦500 one, from an
   * edit that never touched the money.
   *
   * So the draft on screen wins when the box comes back empty. Choosing naira
   * deliberately sends "NGN", which is a different value from nothing at all,
   * and that is still honoured. The rule costs a Pro user one explicit tap to
   * move an invoice back to naira; the other way round costs them the invoice.
   */
  const open = await getOpenDraft(userId);
  // Changing a sent invoice: what it was, for everything the form cannot
  // carry back exactly (9 October 2026).
  const was = editId && /^[0-9a-f-]{36}$/i.test(editId) ? await getSentForEdit(userId, editId).catch(() => null) : null;
  const chosen = (fields.currency ?? "").trim() || (open?.foreign?.currency ?? was?.foreign?.currency ?? "");

  const abroad = await formCurrency(userId, chosen, log);
  if (abroad.stop) {
    await reply(userId, phone, [abroad.words], log);
    return;
  }
  /*
   * An edit in the same currency keeps the rate the client was sent. A fresh
   * one would change the naira they pay over an edit to the notes.
   */
  const quote =
    abroad.quote && was?.foreign && was.foreign.currency === abroad.quote.currency
      ? {
          ...abroad.quote,
          rate: was.foreign.rate,
          source: was.foreign.source,
          fetchedAt: new Date(was.foreign.fetchedAt),
        }
      : abroad.quote;
  const priced = quote ? repriced(doc, quote) : doc;

  if (was) {
    /*
     * Changing a sent invoice: an empty "Paid by" keeps what it had. The box
     * cannot be pre-selected from here (it is hidden for some senders, and a
     * hidden field named in init-values kills the form), so an edit about the
     * price must not quietly turn their PayPal details back into a card link.
     */
    if (!priced.payBy && was.payBy) priced.payBy = was.payBy;
    /*
     * The payment plan left as it opened: the exact split it had. The form
     * lists set plans only, so a 30% deposit opened as "one payment" and
     * came back wiped; the dates set for each stage went the same way.
     */
    if ((fields.plan ?? "") === planIdFor({ depositPercent: was.depositPercent, instalments: was.instalments })) {
      priced.depositPercent = was.depositPercent;
      priced.instalments = was.instalments;
      const sameDue =
        (!priced.dueDate && !was.dueDate) ||
        (!!priced.dueDate && !!was.dueDate && compareCivil(priced.dueDate, was.dueDate) === 0);
      const stages = (await partsFor(was.id)).map((p) => p.dueOn);
      if (sameDue && stages.length >= 2 && stages.some(Boolean)) priced.stageDueDates = stages;
    }
    // VAT still ticked: the rate it had (5% stays 5%), not the form's 7.5%.
    if (priced.vatPercent !== null && was.vatPercent) priced.vatPercent = was.vatPercent;
  }

  /*
   * "Custom deposit": the Deposit box, as a percent or a sum (13 October
   * 2026). Also when the list was left on one payment and the box filled
   * in, which is somebody who skipped the list rather than somebody who
   * wanted no deposit. A listed plan picked over a filled box wins.
   */
  const depositNote: string[] = [];
  const typedDeposit = (fields.deposit ?? "").trim();
  const plan = fields.plan ?? "";
  /*
   * The box opens empty (it cannot be filled in from here; see the Flow), so
   * an empty box on Custom deposit keeps the custom deposit the draft or the
   * sent invoice already had.
   */
  const before = open?.id && !editId ? open : was;
  const kept =
    !typedDeposit && plan === "deposit_custom" && before
      ? before.depositKobo
        ? { minor: before.depositKobo }
        : before.depositPercent
          ? { percent: before.depositPercent }
          : null
      : null;
  if (plan === "deposit_custom" || (typedDeposit && (plan === "" || plan === "one"))) {
    const read = kept ?? readDeposit(typedDeposit);
    const total = priced.foreign ? priced.foreign.amountMinor : totalsFor(priced.lines, priced.vatPercent ?? null).totalKobo;
    priced.instalments = null;
    priced.stageDueDates = null;
    if (read?.percent != null) {
      priced.depositPercent = read.percent;
      priced.depositKobo = null;
    } else if (read?.minor != null && read.minor < total) {
      // Abroad the parts are worked out in naira, so a sum in dollars goes
      // across as its share of the total; at home it stays the exact sum.
      priced.depositPercent = priced.foreign ? Math.round((read.minor / total) * 10_000) / 100 : null;
      priced.depositKobo = priced.foreign ? null : read.minor;
    } else {
      priced.depositPercent = null;
      priced.depositKobo = null;
      depositNote.push(
        para(
          `🤔 ${b(typedDeposit ? `"${typedDeposit}" is not a deposit I can use.` : "Custom deposit, with nothing in the Deposit box.")}`,
          read?.minor != null
            ? "It is the whole invoice or more, so this is one payment. Say *30% deposit* to add one."
            : "So this is one payment. Say *30% deposit* to add one, or open the form again.",
        ),
      );
    }
  }

  /*
   * The design picked on the form, saved as theirs (13 October 2026), before
   * the draft is drawn so the draft is in it. A Pro design on Free is greyed
   * out in the list; checked here rather than trusted all the same.
   */
  const design = TEMPLATES.find((t) => t.ready && t.id === (fields.design ?? "").trim());
  if (design && (!design.pro || (await planOf(userId)) === "pro")) {
    await db().query(
      `UPDATE users SET template_id = $2 WHERE id = $1 AND template_id IS DISTINCT FROM $2`,
      [userId, design.id],
    );
  }

  /*
   * "Custom payment details" chosen, and none saved: ask for them here, and
   * show the draft only once they are in (7 October 2026). It used to send
   * the draft anyway with a card link and a note saying so — a breakdown of
   * Paystack fees under a message saying the details were missing.
   */
  if (priced.payBy === "own" && priced.foreign && !(await savedPaymentDetails(userId))) {
    const target = editId ? await editTarget(userId, editId) : null;
    await saveConversation(userId, "idle", {
      awaitingPayDetails: priced,
      ...(target ? { editingId: target.id, editingNumber: target.number } : {}),
    });
    await reply(userId, phone, [askPayDetails()], log);
    return;
  }

  const outcome = await runEffects([{ type: "save_draft", doc: priced }], userId, businessName, log, {
    today,
    phone,
  });

  // The priced draft, not the one the form sent: a correction typed at the
  // summary is applied to whatever is in here, and the unpriced copy would
  // put the dollar figures back.
  const context: Record<string, unknown> = { doc: priced };
  if (outcome.draftId) context.draftId = outcome.draftId;
  // Changing a sent invoice: the draft goes into it (9 October 2026). Only a
  // form sent for that edit says so; any other form is a new invoice.
  const editing = editId ? await editTarget(userId, editId) : null;
  if (editing) {
    context.editingId = editing.id;
    context.editingNumber = editing.number;
  }

  // An effect that held — the monthly limit — never wrote a draft, and there
  // is nothing for a "yes" to refer to.
  await saveConversation(
    userId,
    outcome.holdAt ?? (outcome.draftId ? "awaiting_confirm" : "idle"),
    outcome.draftId ? context : {},
  );
  const phoneNote = !phoneAllowed
    ? [clientWhatsAppIsPro()]
    : phoneTyped && !clientPhone
      ? [para(`📵 ${b(`"${phoneTyped}" is not a number I can send to.`)}`, "The draft is below without it. Say *their number is 0803 123 4567* to add it.")]
      : [];
  // Lines with work and no amount went on at no charge (form-lines.ts): said
  // above the draft, so a forgotten price is seen before it is sent.
  const free = items.lines.map((l, i) => ({ l, n: i + 1 })).filter((x) => x.l.unitAmountKobo === 0);
  const freeNote = free.length
    ? [
        lines(
          `🆓 ${free.map((x) => b(x.l.description)).join(", ")} ${free.length === 1 ? "is" : "are"} on the invoice at no charge (₦0).`,
          `If that's not right, tell me the price, like ${b(`change ${free[0]!.l.description} to 50k`)}.`,
        ),
      ]
    : [];
  await reply(userId, phone, [...phoneNote, ...freeNote, ...depositNote, ...outcome.lines], log, outcome.buttons, outcome.buttonsImage);

  log.info({ userId, draftId: outcome.draftId, depositPercent, instalments }, "draft from a form");
}

/**
 * The Deposit box: "30%", "30 %", "100000", "100,000", "₦100k", "1.5m".
 * A percent, or a sum in minor units of the form's currency; null for
 * anything else, including a percent that is not between 0 and 100.
 */
export function readDeposit(text: string): { percent?: number; minor?: number } | null {
  const t = text.trim().toLowerCase().replace(/[,\s]/g, "").replace(/^[₦$£€]/, "");
  const pct = /^(\d{1,2}(?:\.\d{1,2})?)%$/.exec(t);
  if (pct) {
    const p = Number(pct[1]);
    return p > 0 && p < 100 ? { percent: p } : null;
  }
  const sum = /^(\d+(?:\.\d{1,2})?)(k|m)?$/.exec(t);
  if (!sum) return null;
  const n = Number(sum[1]) * (sum[2] === "k" ? 1_000 : sum[2] === "m" ? 1_000_000 : 1);
  const minor = Math.round(n * 100);
  return minor > 0 ? { minor } : null;
}

async function handleLogo(
  userId: string,
  mediaId: string,
  phone: string,
  log: FastifyBaseLogger,
): Promise<void> {
  const plan = await planOf(userId);

  if (plan !== "pro") {
    await reply(
      userId,
      phone,
      [
        para(
          `🎨 ${b("Your own logo is a Pro feature.")}`,
          lines(
            "On Pro it replaces the Balans line on every invoice you send.",
            `Reply ${b("upgrade")} to turn it on, and send the image again.`,
          ),
        ),
      ],
      log,
    );
    return;
  }

  const saved = await saveLogo(userId, mediaId, log);

  const said =
    saved.ok
      ? para(
          `✅ ${b("Logo saved.")}`,
          lines(
            "It goes on every invoice and quote you send from now on.",
            `Send another image any time to replace it, or reply ${b("remove logo")} to take it off.`,
          ),
        )
      : saved.why === "too_large"
        ? lines(`📏 ${b("That image is too big.")}`, "Send one under 2MB and I will use it.")
        : saved.why === "not_an_image"
          ? lines(
              `🖼️ ${b("I could not read that as an image.")}`,
              "A PNG or JPG works best.",
            )
          : lines(
              `⚠️ ${b("I could not fetch that image.")}`,
              "Try sending it again in a moment.",
            );

  await reply(userId, phone, [said], log);
}

/** Seven days from a civil date, without pulling in the date module's clock. */
function addDaysTo(c: { y: number; m: number; d: number }, days: number) {
  const at = new Date(Date.UTC(c.y, c.m - 1, c.d) + days * 86_400_000);
  return { y: at.getUTCFullYear(), m: at.getUTCMonth() + 1, d: at.getUTCDate() };
}

/**
 * What the currency box on the form means, and whether it is allowed.
 *
 * The same three gates a typed sentence passes, in the same order, because
 * this path reaches `save_draft` without going near the machine. Empty is
 * naira and is nearly every submission — including every one from an account
 * that never saw the box.
 *
 * A currency the form should not have been able to send is refused rather
 * than quietly read as naira. It can only arrive from somebody replaying an
 * old payload, and treating it as naira would be turning $2,000 into ₦2,000
 * for them.
 */
async function formCurrency(
  userId: string,
  chosen: string | undefined,
  log: FastifyBaseLogger,
): Promise<{ stop: true; words: string } | { stop: false; quote?: Quote }> {
  const said = (chosen ?? "").trim().toUpperCase();
  if (!said || said === "NGN") return { stop: false };

  if (!(FOREIGN as readonly string[]).includes(said)) {
    log.warn({ userId, code: said }, "invoice form sent a currency that is not on it");
    return { stop: true, words: VOICE.currencyNotTaken(said) };
  }
  const code = said as Foreign;

  if (!env.INTL_ENABLED) {
    log.warn({ userId, code }, "invoice form sent a currency while the feature is off");
    return { stop: true, words: VOICE.notInThatCurrency(INFO[code].many) };
  }

  const plan = code === abroadCurrencyFor(await phoneOf(userId)) ? "pro" : await planOf(userId);
  if (plan !== "pro") return { stop: true, words: VOICE.foreignIsPro };

  const quote = await currentRate(code, { log });
  if (!quote) {
    log.error({ userId, code }, "form invoice refused: no rate");
    return { stop: true, words: VOICE.noRateToday(INFO[code].one) };
  }
  return { stop: false, quote };
}

/**
 * Turns the currency box on, for the people who can use it.
 *
 * The invoice form is one published definition and cannot be built per user,
 * so the box is always in the JSON and `visible` decides whether anybody sees
 * it. That decision needs the plan, which needs the database, which is why it
 * happens here rather than in the machine.
 *
 * Off is the safe default and it is what the machine sends. A free account,
 * or a build with international invoicing switched off, sees a form that is
 * exactly the form it saw yesterday — and nothing in it that exists only to
 * be ignored.
 */
type FlowData = Record<string, unknown>;

/**
 * Sends a document to the client's WhatsApp and, if that fails, says so.
 *
 * Silence would be worse than the failure: the draft said "WhatsApp to", so
 * the sender believes it went. Until Meta approves the templates this is the
 * message they get, and it tells them the one thing to do instead.
 */
async function tellIfClientWhatsAppFailed(
  documentId: string,
  userId: string,
  phone: string | undefined,
  log: FastifyBaseLogger,
  updated = false,
): Promise<void> {
  const r = await whatsappDocumentToClient(documentId, log, updated);
  if (r.ok || r.why !== "send_failed" || !phone || !r.to) return;
  const text = await sendText(
    phone,
    para(
      `📵 ${b(`I could not send it to ${displayPhone(r.to)} on WhatsApp.`)}`,
      "Forward the one above to them instead.",
    ),
  );
  if (text.ok) await recordOutbound(userId, text.waMessageId, "sent", { kind: "text" });
}

/** A client number from somebody on Free: said once, and left off the draft. */
/** The user's own invoice named by an edit form's token, or null. */
async function editTarget(userId: string, id: string): Promise<{ id: string; number: number } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { rows } = await db().query<{ id: string; number: number }>(
    `SELECT id, number FROM documents WHERE id = $1 AND user_id = $2 AND type = 'invoice' AND status <> 'draft'`,
    [id, userId],
  );
  return rows[0] ?? null;
}

/**
 * Whether a message reads as payment details rather than chat (9 October
 * 2026). Anything of three letters used to be saved and printed on every
 * invoice abroad, so "Invoice Tunde 20k for logo" could end up on one. Details
 * carry an address, a long number, or the name of a way to pay.
 */
export function looksLikePayDetails(text: string): boolean {
  const t = text.toLowerCase();
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(t)) return true;
  if (/\d[\d\s-]{5,}\d/.test(t)) return true;
  return /\b(paypal|wise|transferwise|iban|swift|bic|sort ?code|routing|account|acct|a\/c|bank|revolut|payoneer|zelle|venmo|cash ?app|grey|chipper|m-?pesa|momo|mobile money|interac|e-?transfer|bsb|crypto|usdt|btc|wallet)\b/.test(t);
}

/** Their saved payment details, or null. */
async function savedPaymentDetails(userId: string): Promise<string | null> {
  const { rows } = await db().query<{ d: string | null }>(`SELECT payment_details AS d FROM users WHERE id = $1`, [userId]);
  return rows[0]?.d?.trim() || null;
}

/** "Custom payment details", with none saved: what to send. */
function askPayDetails(): string {
  return para(
    `💳 ${b("How should your client pay you?")}`,
    // No services named (3 November 2026): how they are paid is theirs to say.
    "Send me the details to put on this invoice: whatever your client needs to pay you.",
    "I will save them for next time, then show you the draft.",
  );
}

function noOwnDetailsYet(foreign = true): string {
  return para(
    `💳 ${b("You have not added your payment details yet.")}`,
    foreign
      ? `This one goes out with a payment link. Type them in "My own details" on the form, or reply ${b("settings")}.`
      : `This one goes out with your bank account. Type them in "My own details" on the form, or reply ${b("settings")}.`,
  );
}

function clientWhatsAppIsPro(): string {
  return para(
    `⭐ ${b("Sending to your client's WhatsApp is a Pro feature.")}`,
    `The draft is below without their number. Reply ${b("upgrade")} to turn it on.`,
  );
}

/**
 * The form's starting data, with what the sender's plan switches on.
 *
 * Only the document forms carry these keys. Onboarding and the rest do not
 * declare them, and a Flow handed one key too many dies at the first tap.
 */
/** The sender's WhatsApp number, for putting their own currency first. */
async function phoneOf(userId: string): Promise<string | null> {
  const { rows } = await db().query<{ wa_phone: string }>(`SELECT wa_phone FROM users WHERE id = $1`, [userId]);
  return rows[0]?.wa_phone ?? null;
}

/**
 * The clients somebody has billed most recently, for the first page of a new
 * invoice (2 November 2026). Eight, newest first, with what we have for each
 * under the name. Titles are cut to the thirty characters a list row shows.
 */
async function recentClients(userId: string): Promise<{ id: string; title: string; description: string }[]> {
  const { rows } = await db().query<{ id: string; name: string; email: string | null; phone: string | null }>(
    `SELECT c.id, c.name, c.email, c.phone
       FROM clients c
       LEFT JOIN LATERAL (
         SELECT MAX(d.created_at) AS last FROM documents d
          WHERE d.client_id = c.id AND d.status <> 'draft'
       ) used ON true
      WHERE c.user_id = $1 AND c.deleted_at IS NULL
        AND used.last IS NOT NULL
      ORDER BY used.last DESC
      LIMIT 8`,
    [userId],
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.name.length > 30 ? `${r.name.slice(0, 29)}…` : r.name,
    description: [r.email, r.phone].filter(Boolean).join(" · ") || "No email or number saved",
  }));
}

/** A saved client of this user's, by the id the form sent back. */
async function savedClient(
  userId: string,
  id: string | undefined,
): Promise<{ name: string; email: string | null; phone: string | null } | null> {
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { rows } = await db().query<{ name: string; email: string | null; phone: string | null }>(
    `SELECT name, email, phone FROM clients WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
    [id, userId],
  );
  return rows[0] ?? null;
}

async function openedForPlan(
  userId: string,
  data: FlowData | undefined,
): Promise<FlowData | undefined> {
  if (!data || !("can_whatsapp_client" in data)) return data;
  const pro = (await planOf(userId)) === "pro";

  /*
   * The currency box, while dollars and pounds are switched on at all. Free
   * sees it with naira the only choice and the other two greyed out, which
   * is how they learn Pro has them; Pro can choose any. The request form has
   * no currency box to switch.
   */
  /*
   * Outside Nigeria their own currency comes first and is free, and a new
   * form starts on it rather than on naira (Phase 3).
   */
  const phone = await phoneOf(userId);
  const abroad = abroadCurrencyFor(phone);
  const currency =
    env.INTL_ENABLED && "can_bill_abroad" in data
      ? {
          show_currency: true,
          // Abroad, the currency they bill in is "home", even where their number
          // maps to none of ours (India: USD), or it opens greyed out.
          /*
           * The currency the form opens on is never one it greys out (31
           * October 2026). Changing a sent dollar invoice after Pro had ended
           * opened the form on USD with USD disabled, and Meta refused the
           * whole message: "(#131009) Parameter value is not valid". What the
           * invoice is already in stays choosable; nothing new is unlocked.
           */
          currencies: keepChosen(currencyOptions(pro, abroad ?? homeCurrencyFor(phone), abroad !== null), data.currency),
          ...(pro || abroad ? { can_bill_abroad: true, amount_help: ABROAD_HELP } : {}),
          ...(abroad && data.currency === "NGN" ? { currency: abroad } : {}),
        }
      : {};

  /*
   * The Design box opens on their own design, with the list their plan
   * allows (13 October 2026). A Pro design kept from a lapsed plan opens on
   * the default, which is what their invoices are drawn in now.
   */
  let designs = {};
  if ("designs" in data) {
    const { rows } = await db().query<{ t: string | null }>(`SELECT template_id AS t FROM users WHERE id = $1`, [userId]);
    const mine = TEMPLATES.find((t) => t.ready && t.id === rows[0]?.t && (pro || !t.pro));
    designs = { designs: designOptions(pro), design: mine?.id ?? DEFAULT_TEMPLATE };
  }

  return {
    ...data,
    ...currency,
    ...designs,
    ...(pro ? { can_whatsapp_client: true, phone_help: PHONE_PRO_HELP } : {}),
  };
}

/**
 * Whether this foreign invoice is over either ceiling, and the words if so.
 *
 * Two limits, checked in the order that explains best: the invoice's own size
 * first, because that is the one the user can see and act on, then the day's
 * running total, which needs a query and is the one they may not have in
 * mind.
 */
async function overForeignCap(
  userId: string,
  foreign: { currency: Foreign; amountMinor: number; rate: number },
  today: Civil,
): Promise<string | null> {
  const caps = defaults.international.invoiceCapMinor;
  const invoiceCapMinor = caps[foreign.currency];
  const priced = formatMoney(foreign.amountMinor, foreign.currency);

  if (foreign.amountMinor > invoiceCapMinor) {
    return VOICE.foreignTooBig(priced, formatMoney(invoiceCapMinor, foreign.currency), false);
  }

  /*
   * The day, across every currency (20 October 2026): twice the dollar
   * ceiling, in naira at today's dollar rate. Per currency, somebody could
   * take two ceilings in each of nine currencies in one day.
   */
  const usd = await currentRate("USD").catch(() => null);
  if (usd) {
    const dailyCapKobo = Math.round(caps.USD * 2 * usd.rate);
    const thisKobo = Math.round(foreign.amountMinor * foreign.rate);
    if ((await foreignNairaToday(userId, today)) + thisKobo > dailyCapKobo) {
      return VOICE.foreignTooBig(priced, `${formatMoney(caps.USD * 2, "USD")} (or the same in other currencies)`, true);
    }
    return null;
  }

  // No dollar rate to add the day up with: each currency on its own ceiling.
  const already = await foreignInvoicedToday(userId, foreign.currency, today);
  if (already + foreign.amountMinor > invoiceCapMinor * 2) {
    return VOICE.foreignTooBig(priced, formatMoney(invoiceCapMinor * 2, foreign.currency), true);
  }
  return null;
}

/**
 * What it takes to price an invoice that is not in naira.
 *
 * Three gates, in the order that costs the user least. The flag first, which
 * is free and decides whether any of this is on at all. Then the plan, which
 * is one query and is the PRD's rule: dollars and pounds are Pro, and a free
 * user gets the upgrade prompt rather than a draft they cannot send. Then the
 * rate, which is the network call and is only worth making for somebody who
 * could actually use the answer.
 *
 * With the flag off this returns no quote and does not stop, which leaves the
 * machine to refuse in its own words. That is deliberate: the refusal belongs
 * with the other refusals, next to the unsupported currencies and the
 * two-currencies-at-once question, rather than being written twice.
 */
async function priceAbroad(
  userId: string,
  parsed: Parsed | undefined,
  log: FastifyBaseLogger,
  /** Set when a correction is changing the money on a draft already abroad. */
  repricing?: Foreign,
  phone?: string,
): Promise<{ stop: true; words: string } | { stop: false; quote?: Quote }> {
  const money = parsed?.money;
  const currency =
    repricing ?? (money?.kind === "foreign" ? money.currency : undefined);
  if (!currency || !env.INTL_ENABLED) return { stop: false };

  // Somebody outside Nigeria invoices in their own currency on any plan;
  // the others are Pro, as they are for everybody (Phase 3).
  const plan = currency === abroadCurrencyFor(phone) ? "pro" : await planOf(userId);
  if (plan !== "pro") {
    log.info({ userId, currency }, "foreign invoice refused: free plan");
    return { stop: true, words: VOICE.foreignIsPro };
  }

  const quote = await currentRate(currency, { log });
  if (!quote) {
    // Section 6: never guess a rate. The alternative to this sentence is an
    // invoice priced at a number nobody can vouch for.
    log.error({ userId, currency }, "foreign invoice refused: no rate");
    return { stop: true, words: VOICE.noRateToday(INFO[currency].one) };
  }

  log.info(
    { userId, currency, rate: quote.rate, source: quote.source },
    "pricing an invoice abroad",
  );
  return { stop: false, quote };
}

/**
 * A command, in the shape the machine expects a parse to be.
 *
 * Only the fields a command can carry are filled in; everything else is the
 * empty answer, because a command says what to do and nothing about a
 * document.
 */
function commandAsParsed(c: { intent: Parsed["intent"]; documentNumber?: number; documentNumbers?: number[] }): Parsed {
  return {
    intent: c.intent,
    correction: null,
    clientName: null,
    clientEmail: null,
    lineItems: [],
    totalKobo: null,
    dueDate: null,
    dueDatePhrase: null,
    documentNumber: c.documentNumber ?? null,
    ...(c.documentNumbers ? { documentNumbers: c.documentNumbers } : {}),
    options: {
      depositPercent: null,
      instalments: null,
      passFeesToClient: null,
      vatPercent: null,
      notes: null,
    },
    confidence: 1,
    // A command names an action, not a price, so it is never in dollars.
    money: { kind: "naira" },
    source: "command",
    missing: [],
  };
}

/** Named so the "not built yet" line reads like the thing they asked for. */
const ACTION_NAMES: Record<string, string> = {
  status: "Invoice status",
  cancel_document: "Cancelling",
  resend_document: "Resending",
  convert_quote: "Converting a quote",
  edit_document: "Editing a sent document",
  payment_request: "Quick payment requests",
  record_payment: "Recording an offline payment",
  stop_reminders: "Reminders",
};

/**
 * What the business-details form opens filled in with.
 *
 * Every value is a string because Flow JSON has no null: a field with nothing
 * in it is an empty one, not a missing one.
 */
async function detailsFor(userId: string): Promise<Record<string, string | number>> {
  const { rows } = await db().query<{
    business_name: string | null;
    email: string | null;
    address: string | null;
    tin: string | null;
    invoice_number_start: number;
  }>(
    `SELECT business_name, email, address, tin, invoice_number_start FROM users WHERE id = $1`,
    [userId],
  );

  const u = rows[0];
  return {
    business_name: u?.business_name ?? "",
    email: u?.email ?? "",
    address: u?.address ?? "",
    tin: u?.tin ?? "",
    // A number, because the field it fills is `input-type: "number"`.
    invoice_start: u?.invoice_number_start ?? 1,
  };
}

/** Reported at boot so nobody wonders why no email arrived. */
export function emailTransport(): string {
  return transport();
}

const PAUSE_BETWEEN_LINES_MS = 700;

async function reply(
  userId: string,
  to: string,
  lines: string[],
  log: FastifyBaseLogger,
  /**
   * Tappable answers. They go on the last line, because that is the one
   * carrying the question — the lines before it are context.
   */
  buttons?: ReplyButton[],
  /** A picture above that last message. Only used when there are buttons. */
  buttonsImage?: string,
): Promise<void> {
  const send = lines.filter((l) => l.trim());

  for (const [i, body] of send.entries()) {
    // A beat between lines. Two messages landing in the same instant read as a
    // dump; a short gap reads as someone typing the second one.
    //
    // The typing bubble is not re-sent here: it hangs off a read receipt for a
    // specific inbound message, and re-marking one already read is not what
    // that call is for. It is shown once when the message arrives, which is
    // when there is actually something to wait for.
    if (i > 0) await new Promise((r) => setTimeout(r, PAUSE_BETWEEN_LINES_MS));

    // An interactive message costs the same as a text one, so this replaces
    // the last line rather than following it.
    const last = i === send.length - 1;
    const withButtons = last && buttons && buttons.length > 0 && buttons.length <= 3;

    let res = withButtons
      ? await sendButtons(to, { body, buttons, headerImage: buttonsImage })
      : await sendText(to, body);

    /*
     * A picture that will not send should not take the message with it.
     *
     * Meta fetches the header image from this API. A slow deploy, a cold
     * cache or a DNS blip and the whole interactive message is rejected. The
     * words underneath say everything the picture does, so they are still
     * worth sending without it.
     */
    if (!res.ok && withButtons && buttonsImage && !res.outsideWindow) {
      log.warn({ userId, reason: res.reason }, "card failed, sending it as words");
      res = await sendText(to, body);
    }

    if (res.ok) {
      await recordOutbound(userId, res.waMessageId, "sent", withButtons ? { kind: "interactive" } : undefined);
    } else {
      // Outside the 24-hour window is a product condition, not an outage: it
      // needs an approved template, and retrying free text cannot help.
      log.error(
        { userId, reason: res.reason, code: res.code, outsideWindow: res.outsideWindow },
        res.outsideWindow ? "cannot reply outside the service window" : "send failed",
      );
      await recordOutbound(userId, null, res.outsideWindow ? "outside_window" : "failed", {
        inWindow: !res.outsideWindow,
      });
      break; // No point sending line two if line one did not land.
    }
  }
}
