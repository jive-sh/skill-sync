import { Effect } from 'effect';
import { readFrontmatter } from '../../skill-check';
import { Jev } from '../jev/interface';
import { sectionsOf, skillBody, skillWords, wordBudgetOf, type SkillText } from '../skills/skill-text';
import { detectRuleRelations, ruleExcerpts } from './rule-relations';

const sectionsForRules = (skill: string, text: string) => sectionsOf(skill, '## Opening rules\n' + skillBody(text))
  .map(section => /^core § Routing\b/.test(section.label)
    ? { ...section, text: section.text.split('\n').filter(line => !line.trimStart().startsWith('|')).join('\n') }
    : section);
const coreRoutes = (text: string) => new Map(sectionsOf('core', text)
  .filter(section => /^core § Routing\b/.test(section.label))
  .flatMap(section => section.text.split('\n'))
  .flatMap(line => {
    const name = /\|\s*`([a-z0-9-]+)`\s*\|\s*$/.exec(line)?.[1];
    return name === undefined ? [] : [[name, line] as const];
  }));

export const isRoutingCompanion = (skill: string, before: string, after: string) => {
  const oldRow = coreRoutes(before).get(skill);
  const newRow = coreRoutes(after).get(skill);
  return oldRow !== undefined && newRow !== undefined && oldRow !== newRow
    && before.replace(oldRow, newRow) === after;
};

export const measureSkillChange = (skill: string, before: string, after: string) => ({
  skill, wordsBefore: skillWords(before), wordsAfter: skillWords(after), budget: wordBudgetOf(after),
});

/** The shared check for the exact projected skill set, used in Draft and on an Install rebase. */
export const checkSkillSetChange = (input: {
  readonly before: ReadonlyArray<SkillText>;
  readonly replacements: ReadonlyMap<string, string>;
  readonly date: string;
  readonly onUsage: NonNullable<Parameters<typeof detectRuleRelations>[0]['onUsage']>;
}) => Effect.gen(function* () {
  const changes = input.before.flatMap(({ skill, text }) => {
    const after = input.replacements.get(skill);
    return after === undefined || after === text ? [] : [{ skill, before: text, after }];
  });
  let growth = 0;
  for (const { skill, before, after } of changes) {
    const { wordsBefore, wordsAfter, budget } = measureSkillChange(skill, before, after);
    const old = wordBudgetOf(before);
    growth += wordsAfter - wordsBefore;
    if (old !== undefined && budget !== old) return `${skill}: the declared word budget must stay in force`;
    if (budget !== undefined && (!Number.isFinite(budget) || wordsAfter > budget)) {
      return `${skill}: ${wordsAfter} words exceeds its declared word budget of ${budget}`;
    }
  }
  if (growth > 0) return `the synced skill set grows by ${growth} words; make room for the new rule in the same change`;

  const oldCore = input.before.find(skill => skill.skill === 'core')?.text ?? '';
  const oldRoutes = coreRoutes(oldCore);
  const newRoutes = coreRoutes(input.replacements.get('core') ?? oldCore);
  const descriptions = new Map<string, string | undefined>();
  for (const { skill, before, after } of changes) {
    const oldFields = readFrontmatter(before);
    const fields = readFrontmatter(after);
    if (oldFields?.get('name') !== fields?.get('name')) return `${skill}: an edit must keep its folder name`;
    if (oldFields?.get('description') !== fields?.get('description')) descriptions.set(skill, fields?.get('description'));
  }
  const jev = yield* Jev;
  for (const skill of new Set([...oldRoutes.keys(), ...newRoutes.keys(), ...descriptions.keys()])) {
    if (!descriptions.has(skill) && oldRoutes.get(skill) === newRoutes.get(skill)) continue;
    const row = newRoutes.get(skill);
    const description = descriptions.get(skill);
    if (!description || !row || row === oldRoutes.get(skill)) return `${skill}: update its description and the matching core routing row together`;
    const answered = yield* jev.ask({
      state: { skill, description, row },
      questions: { matches: { type: 'noul', instructions: 'Do these two routing instructions load the same skill for the same situations? An unrelated wording change or just the same skill name is insufficient.' } },
    });
    yield* input.onUsage(answered);
    if (!(answered.answers.matches >= 0.8)) return `${skill}: its description and core routing row disagree`;
  }

  const all = input.before.flatMap(({ skill, text }) => sectionsForRules(skill, input.replacements.get(skill) ?? text));
  for (const { skill, before, after } of changes) {
    const old = new Map(sectionsForRules(skill, before).map(section => [section.label, ruleExcerpts(section.text)]));
    for (const section of sectionsForRules(skill, after)) {
      const beforeExcerpts = old.get(section.label) ?? [];
      const excerpts = ruleExcerpts(section.text);
      for (const text of new Set(excerpts)) {
        const previousCount = beforeExcerpts.filter(excerpt => excerpt === text).length;
        const count = excerpts.filter(excerpt => excerpt === text).length;
        if (count <= previousCount) continue;
        if (count > 1) return `${section.label}: the edit repeats the same instruction`;
        const relations = yield* detectRuleRelations({
          rule: { text, source: { kind: 'skill', skill, section: section.label }, date: input.date },
          sections: all, onUsage: input.onUsage,
        });
        const relation = relations[0];
        if (relation === undefined) continue;
        if (relation.relation === 'contradicts') return `${section.label} contradicts ${relation.section}: ${relation.excerpt}`;
        return `${section.label} restates ${relation.section}. Edit the existing home or point to it. Existing text: ${relation.excerpt}`;
      }
    }
  }
  return null;
});
