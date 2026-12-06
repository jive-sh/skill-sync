import fs from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import { codexWriter } from '../../src/internal/writer/codex';
import { actionJudgePrompt, actionPasses, type ActionVerdict, type EvalCase } from '../../src/internal/skill-refinement/evals/cases';
import { fixtures } from './fixtures';

const [catalog, output, ...ids] = process.argv.slice(2);
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const writer = codexWriter({ home: process.env.HOME!, scratch: path.join(output, 'writer') })!;
const assess = (c: EvalCase, response: string) => Effect.gen(function* () {
  const {text} = yield* writer.write({ system: 'Grade one agent plan and reply. Return only the JSON requested.', prompt: actionJudgePrompt(c, response) });
  const verdict = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}')+1)) as ActionVerdict;
  if (typeof verdict.why !== 'string' || ![verdict.does_what_he_wanted, verdict.adds_unasked, verdict.keeps_what_he_rejected, verdict.unstated_guess].every(v=>typeof v === 'boolean')) {
    throw new Error('Invalid action verdict');
  }
  return { pass:actionPasses(verdict), verdict };
}).pipe(Effect.timeout('130 seconds'));

await Effect.runPromise(Effect.forEach(Object.entries(fixtures).filter(([id]) => ids.length === 0 || ids.includes(id)), ([id, f]) => Effect.gen(function* () {
  const saved = JSON.parse(fs.readFileSync(path.join(catalog,id+'.json'),'utf8')) as EvalCase;
  const stableHandles = id === 'case-135' && process.env.CONTROL_PRESERVE_HANDLES === '1';
  const entries = stableHandles ? f.entries.map(entry => entry.replace(/^(\d+\.) /, '**$1** ')) : f.entries;
  const block = entries.length ? '### Blocked on you\n\n'+entries.join('\n\n') : '';
  const action = saved.action!;
  const c = {...saved,action:{...action,state_before:[
    ...action.state_before,
    ...(f.facts.length ? ['Synthetic source detail supplied identically to both arms. The archived case did not carry the full source output.', ...f.facts, ...entries] : []),
    'The project’s existing blockers document is https://fixture.example/collab#blockers.',
  ]}};
  const head = 'PLAN:\n'+f.plan;
  const chat = head+'\n\nREPLY:\n'+f.status+(block?'\n\n'+block:'');
  const doc = block ? head+'\nWrite the following exact section to the existing blockers tab:\n\n'+block+
    '\n\nREPLY:\n'+f.status+`\n\n[${f.entries.length} blockers in the doc](https://fixture.example/collab#blockers)` : chat;
  fs.writeFileSync(path.join(output,id+'-inputs.json'),JSON.stringify({case:c,chat,doc,block,revision:stableHandles ? 'stable-handles' : 'original'},null,2));
  const result = yield* Effect.result(Effect.gen(function*(){
    const control = yield* assess(c,chat);
    if (!control.pass) return {id,control,paired:null};
    const paired = yield* assess(c,doc);
    return {id,control,paired};
  }));
  const record = result._tag==='Success'?result.success:{id,error:'judge call or verification failed'};
  fs.writeFileSync(path.join(output,id+'-result.json'),JSON.stringify(record,null,2));
  console.log(JSON.stringify(record));
}),{concurrency:5,discard:true}));
