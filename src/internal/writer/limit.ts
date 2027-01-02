import { Array as EffectArray, Option, String as EffectString } from 'effect';

/**
 * A USAGE LIMIT, AS AN INFERENCE SUBSCRIPTION REFUSES FOR ONE: the one definition every provider's refusal, every selection
 * and every recorded outcome is read by. Claude says "You've hit your weekly limit · resets 6am (UTC)" or "Claude usage limit
 * reached", Codex "You hit your usage limit. Try again at 10:00 PM.", and a 429 "rate limit" or "Too Many Requests".
 */
const USAGE_LIMIT = /hit your .*limit|usage limit|rate limit|too many requests/i;

/** Whether words say a subscription hit a usage limit. Pure. */
export const isUsageLimit = (text: string): boolean => USAGE_LIMIT.test(text);

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] as const;

const capture = (match: RegExpMatchArray, index: number): Option.Option<string> =>
  EffectArray.get(match, index).pipe(Option.flatMap((value) => Option.fromUndefinedOr(value)));

const monthIndex = (name: string): Option.Option<number> => {
  const lower = name.toLowerCase();
  return EffectArray.findFirstIndex(MONTHS, (month) => month === lower);
};

const hour24 = (rawHour: string, meridiem: string): number =>
  (Number(rawHour) % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);

/**
 * The reset a usage-limit message states ("resets 6am (UTC)", "resets 3:30pm (UTC)", "resets Nov 27, 6am (UTC)"), as the
 * first such moment after `at` (unix seconds); none when the message states none it can read. Pure.
 */
export const resetAfter = (input: { readonly message: string; readonly at: number }): Option.Option<number> => {
  const maybeIso = EffectString.match(input.message, /(?:retry|try again) at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)/i).pipe(
    Option.flatMap((match) => capture(match, 1)),
    Option.map((iso) => Date.parse(iso) / 1000),
  );
  if (Option.isSome(maybeIso)) return maybeIso;

  const maybeCodex = EffectString.match(input.message, /try again at (?:(\w{3}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) )?(\d{1,2}):(\d{2}) (am|pm)/i);
  if (Option.isSome(maybeCodex)) {
    const match = maybeCodex.value;
    const from = new Date(input.at * 1000);
    const maybeMonthName = capture(match, 1);
    const maybeMonth = Option.match(maybeMonthName, {
      onNone: () => Option.some(from.getUTCMonth()),
      onSome: monthIndex,
    });
    return Option.all({
      month: maybeMonth,
      rawHour: capture(match, 4),
      rawMinute: capture(match, 5),
      meridiem: capture(match, 6),
    }).pipe(
      Option.map(({ month, rawHour, rawMinute, meridiem }) => {
        const year = Option.match(capture(match, 3), { onNone: () => from.getUTCFullYear(), onSome: Number });
        const day = Option.match(capture(match, 2), { onNone: () => from.getUTCDate(), onSome: Number });
        const at = Date.UTC(year, month, day, hour24(rawHour, meridiem), Number(rawMinute)) / 1000;
        return at > input.at || Option.isSome(maybeMonthName) ? at : at + DAY;
      }),
    );
  }

  return EffectString.match(input.message, /resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i).pipe(
    Option.flatMap((match) =>
      Option.all({
        rawHour: capture(match, 3),
        meridiem: capture(match, 5),
      }).pipe(
        Option.flatMap(({ rawHour, meridiem }) => {
          const hour = hour24(rawHour, meridiem);
          const minute = Option.match(capture(match, 4), { onNone: () => 0, onSome: Number });
          const from = new Date(input.at * 1000);
          const maybeMonthName = capture(match, 1);
          if (Option.isSome(maybeMonthName)) {
            return Option.all({
              month: monthIndex(maybeMonthName.value),
              rawDay: capture(match, 2),
            }).pipe(
              Option.map(({ month, rawDay }) => {
                const day = Number(rawDay);
                const thisYear = Date.UTC(from.getUTCFullYear(), month, day, hour, minute) / 1000;
                return thisYear > input.at ? thisYear : Date.UTC(from.getUTCFullYear() + 1, month, day, hour, minute) / 1000;
              }),
            );
          }
          const today = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), hour, minute) / 1000;
          return Option.some(today > input.at ? today : today + DAY);
        }),
      ),
    ),
  );
};
