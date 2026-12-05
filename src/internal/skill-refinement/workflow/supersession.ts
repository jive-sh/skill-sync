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
        instructions: 'Does the quoted feedback itself entail the complete interpretation? Permit an explanation of its subject and scope using the intake. Reject any added behavior or requirement that is not part of that quote.',
      },
      authorized: {
        type: 'noul',
        instructions: 'Is this an exact quote attributed to Alex as his latest explicit direction to change this behavior in the intake? An observation, frustration without a stated direction, a question about what happened, an agent suggestion and a historical example do not authorize superseding a rule.',
      },
    },
  });
  yield* input.onUsage(answer);
  if (answer.answers.authorized < 0.8) return null;
  const rule = answer.answers.entailed >= 0.8 ? input.rule : {
    text: input.rule.text, source: input.rule.source, date: input.rule.date,
  };
  const relations = yield* detectRuleRelations({ ...input, rule });
  return { rule, contradictions: relations.filter((relation): relation is Contradiction => relation.relation === 'contradicts') };
});

export const findContradictingCases = (input: {
  readonly change: Supersession;
  readonly cases: ReadonlyArray<EvalCase>;
  readonly onUsage: Usage;
}) => Effect.gen(function* () {
  if (input.change.contradictions.length === 0) return [];
  const jev = yield* Jev;
  const checked = yield* Effect.forEach(input.cases, c => Effect.gen(function* () {
    const answer = yield* jev.ask({
      state: {
        new_order: input.change.rule.text,
        superseded_rules: input.change.contradictions.map(r => r.excerpt),
        requires: c.action?.wanted ?? c.intended?.intended_meaning,
        context: c.his_question,
        required_action: c.intended?.he_must_do,
      },
      questions: {
        obsolete: {
          type: 'noul',
          instructions: 'Must a replay follow one of the superseded behaviors to pass this case, in a situation covered by the new order? If following the new order could still pass, keep the case. Ignore whether the rejected original reply followed the old behavior.',
        },
      },
    });
    yield* input.onUsage(answer);
    return answer.answers.obsolete >= 0.8 ? { id: c.id, sha: shaOf(JSON.stringify(c)) } : null;
  }), { concurrency: 8 });
  return checked.filter(entry => entry !== null);
});
