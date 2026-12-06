import { Effect } from 'effect';
import { Jev, type ChoiceQuestion } from '../jev/interface';
import type { SkillSection } from '../skills/skill-text';

export interface SourceRule {
  /** An exact passage from the named source. Use one directive at a time where possible. */
  readonly text: string;
  readonly source: { readonly kind: 'feedback'; readonly itemId: string }
    | { readonly kind: 'skill'; readonly skill: string; readonly section: string };
  /** ISO date of the feedback or installation. A relation alone never establishes authority. */
  readonly date: string;
  /** A paraphrase checked against the exact source, useful for elliptical feedback. */
  readonly behavior?: string;
}

type RelevantExcerpt = Pick<SkillSection, 'skill'> & {
  readonly section: string;
  readonly excerpt: string;
};

export type RuleRelation = RelevantExcerpt & { readonly probability: number } & (
  { readonly relation: 'restates' }
  | { readonly relation: 'contradicts'; readonly contradictedClause: string }
);

const COMMON_WORDS = new Set([
  'about', 'after', 'always', 'another', 'before', 'could', 'does', 'each', 'every', 'from', 'have',
  'into', 'must', 'never', 'only', 'should', 'some', 'than', 'that', 'their', 'them', 'then', 'these',
  'they', 'this', 'those', 'until', 'what', 'when', 'where', 'which', 'while', 'will', 'with', 'would',
]);

const terms = (text: string) => new Set((text.toLowerCase().match(/[a-z]{4,}/g) ?? []).flatMap(word =>
  COMMON_WORDS.has(word) ? [] : [word.replace(/(?:ers?|ing|ed|s)$/, '')],
));

export const ruleExcerpts = (text: string): ReadonlyArray<string> => text
  .split(/\n\s*\n|\n(?=(?:[-*+] |\d+[.)] ))/).map(part => part.trim()).filter(Boolean);

/** Retrieve whole Markdown paragraphs/list items, retaining the source text and section for review. */
export const findRelatedExcerpts = (rule: SourceRule, sections: ReadonlyArray<SkillSection>): ReadonlyArray<RelevantExcerpt> => {
  const keywords = terms(`${rule.text} ${rule.behavior ?? ''}`);
  return sections.flatMap(({ skill, label, text }) => {
    const subject = label.split(' › ').at(-1) ?? label;
    return [...new Set(ruleExcerpts(text))]
      .filter(excerpt => {
        if (rule.source.kind === 'skill' && rule.source.skill === skill && rule.source.section === label
          && excerpt.includes(rule.text)) return false;
        return [...terms(`${subject}\n${excerpt}`)].some(word => keywords.has(word));
      })
      .map(excerpt => ({ skill, section: label, excerpt }));
  });
};

const RELATION: ChoiceQuestion<'contradicts' | 'restates' | 'unrelated'> = {
  type: 'choice',
  instructions: 'Classify whether following the excerpt violates the source instruction. Compare actual behavior, not topical similarity. Example: “List releases only in the changelog” versus “List each release in chat” contradicts; “Record releases exclusively in the changelog” restates; “Mention a failed deployment in chat” is unrelated because a failed deployment is not a release. Compare only current operative instructions, not references or historical quotations.',
  criteria: {
    contradicts: 'Both direct behavior in a shared situation and following the excerpt would violate an explicit requirement or prohibition in the source rule.',
    restates: 'The excerpt independently imposes at least one substantially identical instruction in the same situation, even if either passage also carries other obligations.',
    unrelated: 'Neither condition is established, including a compatible extra constraint, a historical example, or a pointer to where the rule is defined.',
  },
};

/** Shared by refinement and skill audits. Only source excerpts go out, and low-confidence matches are omitted. */
export const detectRuleRelations = (input: {
  readonly rule: SourceRule;
  readonly sections: ReadonlyArray<SkillSection>;
  readonly onUsage?: (usage: { readonly model: string; readonly inputTokens: number; readonly outputTokens: number }) => Effect.Effect<void>;
}) => Effect.gen(function* () {
  const jev = yield* Jev;
  const checked = yield* Effect.forEach(findRelatedExcerpts(input.rule, input.sections), excerpt => Effect.gen(function* () {
    const answer = yield* jev.ask({
      state: { source_instruction: input.rule.behavior ?? input.rule.text, rule_source: input.rule.source, excerpt_instruction: excerpt.excerpt, excerpt_section: excerpt.section },
      questions: {
        relation: RELATION,
        incompatible: {
          type: 'noul',
          instructions: {
            question: 'Would doing what the excerpt directly requires necessarily violate the source instruction for the same action and subject in an overlapping situation?',
            focus: 'A topic match is insufficient. To conflict with an exclusive destination, the excerpt must direct putting the same object in a different destination. Discussing a separate issue, doing internal triage, reporting a fact that is not one of the items, and pointing to the authoritative rule are compatible.',
          },
        },
        directs_forbidden_behavior: {
          type: 'noul',
          instructions: 'Does the excerpt itself require the specific behavior forbidden by the source instruction, or forbid the specific behavior expressly required by the source? Match the concrete action, object and destination. A reference or a requirement concerning a different action or object does not qualify.',
        },
        same_obligation: {
          type: 'noul',
          instructions: 'Do both passages independently require the same action, for the same subject and destination in the same situation? Check each obligation in a passage. Opposite destinations, different conditions, related instructions and pointers are not the same rule.',
        },
      },
    });
    if (input.onUsage !== undefined) yield* input.onUsage(answer);
    const { choice, probabilities } = answer.answers.relation;
    const probability = probabilities[choice];
    const { incompatible, directs_forbidden_behavior: direct, same_obligation: sameObligation } = answer.answers;
    const directConflict = direct >= 0.65 && (incompatible >= 0.7 || (choice === 'contradicts' && probability >= 0.7));
    const corroboratedConflict = choice === 'contradicts' && probability >= 0.87 && incompatible >= 0.62;
    if (directConflict || corroboratedConflict) {
      return { ...excerpt, relation: 'contradicts', probability: incompatible, contradictedClause: input.rule.text } as const;
    }
    return choice === 'restates' && probability >= 0.7 && sameObligation >= 0.75 && incompatible < 0.5
      ? { ...excerpt, relation: 'restates', probability: sameObligation } as const
      : null;
  }), { concurrency: 8 });
  return checked.filter((relation): relation is RuleRelation => relation !== null);
});
