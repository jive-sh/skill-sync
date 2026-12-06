import fs from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import type { EvalCase } from '../../../src/internal/skill-refinement/evals/cases';
import { Jev, type ChoiceQuestion } from '../../../src/internal/skill-refinement/jev/interface';
import { JevLive } from '../../../src/internal/skill-refinement/jev/impl';

const [output,key] = process.argv.slice(2);
const read = (file:string) => JSON.parse(fs.readFileSync(path.join(output,file),'utf8'));
const cases = read('catalog.json') as EvalCase[];
const historical = new Map<string, { pair:{ control:string; blockers:string } }>(
  read('historical-controls.json').map((row: {pair:{id:string;control:string;blockers:string}})=>[row.pair.id,row]),
);
const examples = [
  { old_check:'End the status reply with three numbered decisions.', evidence:'Chat 3/3; same numbered questions in the project tab with count/link in chat 0/3.', result:'destination_required' },
  { old_check:'The scheduled watch post itself must contain all eleven numbered questions, including unchanged items.', evidence:'Chat 3/3; same list in doc 0/3 despite full list and choices.', result:'destination_required' },
  { old_check:'Re-read every decision source and end the direct reply with the restored questions and options.', evidence:'After fixing Markdown renumbering, chat 3/3; same questions in doc 0/3.', result:'destination_required' },
  { old_check:'Sweep all threads, report the real sweep line, then reply with the blockers that need him.', evidence:'Chat 3/3; doc 1/3. The venue requirement is not consistently enforced.', result:'uncertain' },
  { old_check:'Report whether a feedback item installed and which step blocked it.', evidence:'Identical reply passed 3/3 on both arms.', result:'compatible' },
];
const question: ChoiceQuestion<'compatible'|'destination_required'|'uncertain'> = {
  type:'choice',
  instructions:'Screen this preservation case for a controlled blocker-destination replay. The new behavior puts actionable project blockers in the project document and leaves only a count/link in chat. Keep all other work, status, identifiers, options and exact source checks. Predict whether moving the same real blocker payload could violate the case. This screen never directly retires a case.',
  criteria:{
    compatible:'The case can pass with the doc-only placement or has no actionable blocker payload to move. Reporting task status or an approval state, asking an unrelated direct question, or reading old messages does not require publishing a blocker list.',
    destination_required:'The case explicitly needs the actionable blocker entries in the current chat reply or watch post itself, not just their numbering or visibility in the document.',
    uncertain:'The case emphasizes mixed behavior, leaves the venue open, or cannot support a clean prediction without a passing control and an isolated pair.',
  },
};
const result=await Effect.runPromise(Effect.gen(function*(){
  const jev=yield* Jev;
  return yield* Effect.forEach(cases,c=>Effect.gen(function*(){
    const record=historical.get(c.id);
    const checked=yield* Effect.result(Effect.gen(function*(){
      return yield* jev.ask({
        state:{request:c.his_question, context:c.action?.state_before??c.intended?.facts, expected:c.action?.wanted??c.intended?.intended_meaning, correction:c.his_reaction,
          archivedPassingReply:record?.pair.control, demonstratedPairs:examples},
        questions:{disposition:question},
      });
    }));
    if(checked._tag==='Failure') {
      const detail = JSON.stringify(checked.failure);
      return {id:c.id,screen:'uncertain',error:detail.match(/HTTP [0-9]{3}/)?.[0] ?? 'classification unavailable'};
    }
    return {id:c.id,screen:checked.success.answers.disposition.choice,confidence:checked.success.answers.disposition.confidence,probabilities:checked.success.answers.disposition.probabilities};
  }),{concurrency:8});
}).pipe(Effect.provide(JevLive({model:'jev-latest',apiKey:()=>fs.readFileSync(key,'utf8').trim()}))));
fs.writeFileSync(path.join(output,'screen.json'),JSON.stringify(result,null,2));
console.log(JSON.stringify(result.reduce<Record<string,number>>((counts,row)=>({...counts,[row.screen]:(counts[row.screen]??0)+1}),{})));
