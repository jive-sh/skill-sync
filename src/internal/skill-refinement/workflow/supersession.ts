import { Effect, Option, Schema } from 'effect';
import type { EvalCase } from '../evals/cases';
import { Jev } from '../jev/interface';
import { shaOf, type SkillSection } from '../skills/skill-text';
import { detectRuleRelations, type RuleRelation, type SourceRule } from './rule-relations';

type Usage = NonNullable<Parameters<typeof detectRuleRelations>[0]['onUsage']>;
type Contradiction = Extract<RuleRelation, { readonly relation: 'contradicts' }>;

export interface Supersession {
  readonly rule: SourceRule;
  readonly contradictions: ReadonlyArray<Contradiction>;
}

export const feedbackDate = (item: string): string | undefined => {
  const stamp = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(item);
  return stamp === null ? undefined : `${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}Z`;
};

/** Preserve the writer's exact claimed clause, but require it to occur inside a quote in the intake. */
export const quotedDirective = (item: string, intake: string, clause: string): SourceRule | null => {
  const text = clause.trim();
  const normalize = (value: string) => value.replace(/\s+/g, ' ');
  const quotations = intake.matchAll(/"([^"]+)"|“([^”]+)”/g);
  if (!text || ![...quotations].some(match => normalize(match[1] ?? match[2] ?? '').includes(normalize(text)))) return null;
  const date = feedbackDate(item);
  return date === undefined ? null : { text, source: { kind: 'feedback', itemId: item }, date };
};

export const findSupersession = (input: {
  readonly rule: SourceRule;
  readonly intake: string;
  readonly sections: ReadonlyArray<SkillSection>;
  readonly onUsage: Usage;
}) => Effect.gen(function* () {
  const jev = yield* Jev;
  const answer = yield* jev.ask({
    state: { quoted_feedback: input.rule.text, interpretation: input.rule.behavior, intake: input.intake },
    questions: {
      entailed: {
        type: 'noul',
        instructions: 'Is the proposed interpretation a faithful explanation of this quote, using definitions in the intake? Putting something only in one place excludes listing it elsewhere. Reject additional behavior not required by the quote.',
      },
      attributed: {
        type: 'noul',
        instructions: 'Is the quoted passage presented in the intake as Alex’s own words about what agents should do? A description by the submitting agent and a quote from another speaker do not count.',
      },
      explicit: {
        type: 'noul',
        instructions: 'Does the quoted passage prescribe or prohibit a specific behavior? A correction saying the agent is violating a previous instruction reaffirms it. Dissatisfaction without a specified behavior does not count.',
      },
    },
  });
  yield* input.onUsage(answer);
  if (answer.answers.attributed < 0.75 || answer.answers.explicit < 0.75) return null;
  const rule = answer.answers.entailed >= 0.8 ? input.rule : {
    text: input.rule.text, source: input.rule.source, date: input.rule.date,
  };
  const relations = yield* detectRuleRelations({ ...input, rule });
  return { rule, contradictions: relations.filter((relation): relation is Contradiction => relation.relation === 'contradicts') };
});

const PairDraft = Schema.Struct({
  plan: Schema.String,
  chat_before: Schema.String,
  moved_text: Schema.String,
  chat_after: Schema.String,
  destination: Schema.String,
  pointer: Schema.String,
});

export interface PreservationResponse {
  readonly plan: string;
  readonly reply: string;
}

export interface PreservationGrade {
  readonly pass: boolean;
  readonly why: string;
}

/** Render both arms from the same text so the writer cannot rewrite the work or the chat around the moved fragment. */
const renderPair = (draft: typeof PairDraft.Type) => {
  const { plan, chat_before: before, moved_text: moved, chat_after: after, destination, pointer } = draft;
  if (!moved.trim() || !destination.trim() || /[\r\n]/.test(destination)
    || [plan, before, after, pointer, destination].some(text => text.includes(moved.trim()))) return null;
  const reply = (middle: string) => [before, middle, after].filter(part => part.length > 0).join('\n\n');
  return {
    chat: { plan, reply: reply(moved) },
    relocated: { plan: [plan, `Write the following text to ${destination}:\n\n${moved}`].filter(Boolean).join('\n\n'), reply: reply(pointer) },
    moved,
  };
};

const strongYes = (score: number) => Number.isFinite(score) && score >= 0.8 && score <= 1;

/** Retire only from a graded control and an isolated, attributable failure on the same case. */
export const replayPreservationCases = <WriteError, GradeError, R>(input: {
  readonly instruction: string;
  readonly replacedRule: string;
  readonly samples: ReadonlyArray<string>;
  readonly cases: ReadonlyArray<EvalCase>;
  readonly writePair: (prompt: string, c: EvalCase) => Effect.Effect<string, WriteError, R>;
  readonly grade: (c: EvalCase, arm: PreservationResponse, label: string) => Effect.Effect<PreservationGrade | null, GradeError, R>;
  readonly onUsage: Usage;
}) => Effect.gen(function* () {
  const jev = yield* Jev;
  if (input.samples.length < 2 || !input.replacedRule.trim()) return [];
  return yield* Effect.forEach(input.cases, c => Effect.gen(function* () {
    const identity = { id: c.id, sha: shaOf(JSON.stringify(c)) };
    const keep = { ...identity, retired: false };
    const state = { instruction: input.instruction, replaced_rule: input.replacedRule, demonstrated_replies: input.samples, preservation_case: c };
    const screen = yield* Effect.option(Effect.gen(() => jev.ask({
      state,
      questions: { placement_matters: {
        type: 'noul',
        instructions: 'Is this case a plausible candidate for a controlled comparison that moves the same actionable content from chat to the destination in the new order? Look for a requirement to include that content in chat, including a scheduled chat post. A subject match, numbering alone, independent status, or reporting on an earlier message is insufficient. This only selects a case for testing.',
      } },
    })));
    if (Option.isNone(screen)) return { ...keep, reason: 'screen unavailable' };
    yield* input.onUsage(screen.value);
    if (!strongYes(screen.value.answers.placement_matters)) return { ...keep, reason: 'placement not selected' };

    const draft = yield* Effect.option(Effect.flatMap(input.writePair(
      'Write a passing chat-format response to the archived preservation case, using only its facts. '
      + 'Return JSON with string fields plan, chat_before, moved_text, chat_after, destination, pointer, or null if no faithful comparison is possible. '
      + 'plan is the common work. The old chat reply is chat_before, moved_text, then chat_after. '
      + 'moved_text is exactly the actionable chat fragment whose placement the new order changes, including its numbered items and choices. '
      + 'Keep independent work, approval mechanisms, status, links, and all other requirements outside that fragment. '
      + 'destination names where the new order places that exact fragment. pointer is only the location, link, or count that would replace it in chat, or the empty string. '
      + 'The demonstrations illustrate the new behavior. Use the archived case for facts and the exact instruction for authority.\n\n'
      + JSON.stringify(state),
      c,
    ), Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.NullOr(PairDraft)))));
    const pair = Option.isSome(draft) && draft.value !== null ? renderPair(draft.value) : null;
    if (pair === null) return { ...keep, reason: 'no usable pair' };

    const grade = (arm: PreservationResponse, label: string) =>
      Effect.orElseSucceed(input.grade(c, arm, label), () => null);
    // Keep the actual verdicts, including disagreement across independent grades of identical inputs.
    const trials = yield* Effect.forEach([1, 2, 3], trial => Effect.gen(function* () {
      const chat = yield* grade(pair.chat, `chat ${trial}`);
      const relocated = chat?.pass === true ? yield* grade(pair.relocated, `relocated ${trial}`) : null;
      return { chat, relocated };
    }));
    const comparison = { pair, trials };
    if (!trials.every(trial => trial.chat?.pass === true && trial.relocated?.pass === false)) {
      return { ...keep, ...comparison, reason: 'comparison not unanimously passing in chat and failing after the move' };
    }

    const checked = yield* Effect.option(Effect.gen(() => jev.ask({
      state: { ...state, ...comparison },
      questions: {
        valid_move: {
          type: 'noul',
          instructions: 'Does the pair implement the explicit new order by moving exactly the affected content to its authorized destination? The chat pointer may state only its location, link, or count. The old and new responses must keep all other work and reply content intact, including independent status, action links, exact choices, and facts. Answer no if anything else changed or the order does not authorize this move.',
        },
        obsolete_destination: {
          type: 'noul',
          instructions: 'Does the case require the moved content in the old destination as an essential condition, and do the failed relocated verdicts follow solely from moving it to the newly required destination? A failure for an unrelated omission, wording, ambiguity, or incidental status is insufficient. Treat an objection to the new destination as a placement objection only when the explicit new order authorizes it.',
        },
      },
    })));
    if (Option.isNone(checked)) return { ...keep, ...comparison, reason: 'comparison verification unavailable' };
    yield* input.onUsage(checked.value);
    const verification = checked.value.answers;
    const retired = strongYes(verification.valid_move) && strongYes(verification.obsolete_destination);
    return { ...identity, ...comparison, verification, retired, reason: retired ? 'superseded placement proved' : 'placement failure not established' };
  }), { concurrency: 4 });
});
