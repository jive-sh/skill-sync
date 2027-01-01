import type { InferenceSubscription } from './interface';

/**
 * A USAGE LIMIT, AS AN INFERENCE SUBSCRIPTION REFUSES FOR ONE: the one definition every provider's refusal, every selection
 * and every recorded outcome is read by. Claude says "You've hit your weekly limit · resets 6am (UTC)" or "Claude usage limit
 * reached", Codex "You hit your usage limit. Try again at 10:00 PM.", and a 429 "rate limit" or "Too Many Requests".
 */
const USAGE_LIMIT = /hit your .*limit|usage limit|rate limit|too many requests/i;

/** Whether words say a subscription hit a usage limit. Pure. */
export const isUsageLimit = (text: string): boolean => USAGE_LIMIT.test(text);

/**
 * A BILLING REFUSAL: the provider would not do the work because the account it bills has no credit left, which no item
 * caused. Claude says "Credit balance is too low" or "Credit balance too low · Add funds: …"
 * (https://code.claude.com/docs/en/errors#credit-balance-is-too-low), Codex "Your workspace is out of credits. …"
 * (`UsageLimitReachedError` in https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/protocol/src/error.rs).
 * Codex's "Quota exceeded. Check your plan and billing details." is not one: it also stands for an organization's usage limit.
 */
const BILLING = /credit balance (?:is )?too low|workspace is out of credits/i;

/** Whether words say a subscription refused for billing. Read only where they say no usage limit (`isUsageLimit`). Pure. */
export const isBillingRefusal = (text: string): boolean => BILLING.test(text);

/** The reason a billing refusal is recorded with: the task, which others read, gets that fact and never the provider's words. */
export const billingRefusal = (provider: InferenceSubscription['provider']): string => `${provider} refused the request for billing`;

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * The reset a usage-limit message states ("resets 6am (UTC)", "resets 3:30pm (UTC)", "resets Nov 27, 6am (UTC)"), as the
 * first such moment after `at` (unix seconds); none when the message states none it can read. Pure.
 */
export const resetAfter = (input: { readonly message: string; readonly at: number }): number | null => {
  const iso = /(?:retry|try again) at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)/i.exec(input.message)?.[1];
  if (iso !== undefined) return Date.parse(iso) / 1000;
  const codex = /try again at (?:(\w{3}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) )?(\d{1,2}):(\d{2}) (am|pm)/i.exec(input.message);
  if (codex !== null) {
    const from = new Date(input.at * 1000);
    const month = codex[1] === undefined ? from.getUTCMonth() : MONTHS.indexOf(codex[1].toLowerCase());
    if (month === -1) return null;
    const hour = Number(codex[4]) % 12 + (codex[6]!.toLowerCase() === 'pm' ? 12 : 0);
    const at = Date.UTC(Number(codex[3] ?? from.getUTCFullYear()), month, Number(codex[2] ?? from.getUTCDate()), hour, Number(codex[5])) / 1000;
    return at > input.at || codex[1] !== undefined ? at : at + DAY;
  }
  const m = /resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i.exec(input.message);
  if (m === null) return null;
  const hour = (Number(m[3]) % 12) + (m[5]!.toLowerCase() === 'pm' ? 12 : 0);
  const minute = m[4] === undefined ? 0 : Number(m[4]);
  const from = new Date(input.at * 1000);
  if (m[1] !== undefined) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month < 0) return null;
    const thisYear = Date.UTC(from.getUTCFullYear(), month, Number(m[2]), hour, minute) / 1000;
    return thisYear > input.at ? thisYear : Date.UTC(from.getUTCFullYear() + 1, month, Number(m[2]), hour, minute) / 1000;
  }
  const today = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), hour, minute) / 1000;
  return today > input.at ? today : today + DAY;
};
