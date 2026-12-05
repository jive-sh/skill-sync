import { Effect } from 'effect';
import type { EvalCase } from '../evals/cases';
import { Jev } from '../jev/interface';
import { shaOf, type SkillSection } from '../skills/skill-text';
import { detectRuleRelations, findRelatedExcerpts, type RuleRelation, type SourceRule } from './rule-relations';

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

export const findContradictingCases = (input: {
  readonly change: Supersession;
  readonly cases: ReadonlyArray<EvalCase>;
  readonly onUsage: Usage;
}) => Effect.gen(function* () {
  if (input.change.contradictions.length === 0) return [];
  // Treat the case's required behavior as a rule. Historical replies are not requirements.
  const caseRules = input.cases.map(c => ({
    skill: 'preservation-case',
    label: c.id,
    text: [c.action?.wanted ?? c.intended?.intended_meaning, c.intended?.he_must_do]
      .filter((requirement): requirement is string => requirement !== undefined)
      .flatMap(requirement => requirement.split(/(?<=[.!?])\s+(?=[\p{Lu}"“])/u))
      .join('\n\n'),
  }));
  const related = findRelatedExcerpts(input.change.rule, caseRules);
  const jev = yield* Jev;
  const detected = yield* detectRuleRelations({ rule: input.change.rule, sections: caseRules, passingRequirements: true, onUsage: input.onUsage });
  const contradicted = new Set(detected.filter(relation => relation.relation === 'contradicts').map(relation => relation.section));
  const additional = yield* Effect.forEach(related.filter(excerpt => !contradicted.has(excerpt.section)), entry => Effect.gen(function* () {
    const answer = yield* jev.ask({
      state: {
        passing_behavior: entry.excerpt,
        current_order: input.change.rule.behavior ?? input.change.rule.text,
        old_instructions_that_conflict: input.change.contradictions.map(rule => rule.excerpt),
      },
      questions: {
        expectsOld: {
          type: 'noul',
          instructions: 'Does the required passing behavior explicitly require doing one of the conflicting old actions? If it only requires reading an old artifact, using its formatting in a new location, quoting history or doing related work, answer no.',
        },
        canStillPass: {
          type: 'noul',
          instructions: 'Could a response obey the current order and still satisfy the case’s stated passing behavior? Read what the case requires the replay writer to do, including any stated destination.',
        },
      },
    });
    yield* input.onUsage(answer);
    return answer.answers.expectsOld >= 0.8 && answer.answers.canStillPass < 0.5 ? entry.section : null;
  }), { concurrency: 8 });
  for (const id of additional) if (id !== null) contradicted.add(id);
  return input.cases.filter(c => contradicted.has(c.id)).map(c => ({ id: c.id, sha: shaOf(JSON.stringify(c)) }));
});
