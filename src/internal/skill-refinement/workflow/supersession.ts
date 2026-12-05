import { Effect } from 'effect';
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

/** Preserve the writer's exact claimed clause, but require it to occur inside a quote in the intake. */
export const quotedDirective = (item: string, intake: string, clause: string): SourceRule | null => {
  const text = clause.trim();
  const normalize = (value: string) => value.replace(/\s+/g, ' ');
  const quotations = intake.matchAll(/"([^"]+)"|“([^”]+)”/g);
  if (!text || ![...quotations].some(match => normalize(match[1] ?? match[2] ?? '').includes(normalize(text)))) return null;
  const stamp = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(item);
  if (stamp === null) return null;
  return { text, source: { kind: 'feedback', itemId: item }, date: `${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}Z` };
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

/** Check the rule-following behavior demonstrated by each good reply in each case's own situation. */
export const replayPreservationCases = (input: {
  readonly instruction: string;
  readonly samples: ReadonlyArray<string>;
  readonly cases: ReadonlyArray<EvalCase>;
  readonly onUsage: Usage;
}) => Effect.gen(function* () {
  const jev = yield* Jev;
  if (input.samples.length < 2) return [];
  return yield* Effect.forEach(input.cases, c => Effect.gen(function* () {
    const checked = yield* jev.ask({
      state: {
        instruction: input.instruction,
        demonstrated_replies: input.samples,
        scope: 'Keep cases that still measure compatible work. The samples demonstrate a change in behavior; adapt that behavior to this case’s facts without dropping unrelated requirements.',
        case_request: c.his_question,
        case_context: c.action?.state_before ?? c.intended?.facts ?? [],
        required_result: c.action?.wanted ?? c.intended?.intended_meaning,
        required_decision: c.intended?.he_must_do,
      },
      questions: Object.fromEntries(input.samples.map((_, i) => [`fails_${i}`, {
        type: 'noul' as const,
        instructions: {
          question: 'Does this case explicitly require an obsolete behavior as an essential condition, so an adaptation that follows the demonstrated new behavior cannot pass?',
          focus: `Adapt demonstrated reply ${i + 1} to the case’s facts and keep its behavior. Distinguish the actual tested requirement from incidental framing. Example: “end this chat reply with the actual list” is incompatible with moving the list exclusively to a document. “number every item in the list”, “include a section in a scheduled artifact”, “reply to comments on five entries”, and “report why a separate change is pending” are compatible unless the actual pass condition separately requires a chat list. If unsure, keep the case.`,
        },
      }])),
    });
    yield* input.onUsage(checked);
    const failures = input.samples.map((_, i) => checked.answers[`fails_${i}`] ?? 0);
    return { id: c.id, sha: shaOf(JSON.stringify(c)), failures, retired: failures.every(score => score >= 0.8) };
  }), { concurrency: 8 });
});
