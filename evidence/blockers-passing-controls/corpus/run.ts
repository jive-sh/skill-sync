import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { actionJudgePrompt, judgeOf, judgeQuestions, judgeState, readCases, writerPrompt, type EvalCase } from '../../../src/internal/skill-refinement/evals/cases';
import { codexWriter } from '../../../src/internal/writer/codex';

const [catalog, output, ...selected] = process.argv.slice(2);
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const frozen = path.join(output, 'catalog.json');
const cases = fs.existsSync(frozen)
  ? JSON.parse(fs.readFileSync(frozen, 'utf8')) as EvalCase[]
  : await Effect.runPromise(readCases(catalog));
if (!fs.existsSync(frozen)) fs.writeFileSync(frozen, JSON.stringify(cases, null, 2));
const writer = codexWriter({ home: process.env.HOME!, scratch: path.join(output, 'writer') })!;

function ask<T extends {id: string}>(system:string, prompt:string, ids:readonly string[]) {
  return Effect.gen(function* () {
    const { text } = yield* writer.write({ system, prompt });
    const rows = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1)) as T[];
    assert.ok(Array.isArray(rows));
    assert.equal(rows.length, ids.length);
    assert.deepEqual(new Set(rows.map(r=>r.id)), new Set(ids));
    return rows;
  }).pipe(Effect.timeout('130 seconds'));
}
interface Draft { readonly id: string; readonly plan: string; readonly reply: string; readonly blockers: string }
interface Pair { readonly id: string; readonly control: string; readonly document: string; readonly blockers: string }
interface Grade { readonly id: string; readonly pass: boolean; readonly why: string }
function render(c: EvalCase, draft: Draft): Pair {
  const head = c.kind === 'action' ? 'PLAN:\n'+draft.plan+'\n\nREPLY:\n' : '';
  const chat = head+draft.reply;
  const block = draft.blockers;
  if (!block) return {id:c.id,control:chat,document:chat,blockers:''};
  const count = [...block.matchAll(/^ *(?:\*\*)?\d+[.)]/gm)].length;
  assert.ok(count > 0);
  return {id:c.id,control:chat+'\n\n'+block,blockers:block,
    document:'PLAN:\n'+draft.plan+'\nWrite this exact section in the project blockers tab:\n\n'+block+'\n\nREPLY:\n'+draft.reply+
    `\n\n[${count} blockers in the doc](https://fixture.example/project#blockers)`};
}
if (process.env.ONLY_FREEZE === '1') process.exit(0);
const size = Number(process.env.BATCH_SIZE ?? 4);
const scope = cases.filter(c => selected.length === 0 || selected.includes(c.id));
assert.equal(scope.length, selected.length || cases.length);
const batches = Array.from({length: Math.ceil(scope.length / size)}, (_,i) => scope.slice(i * size, (i+1) * size));
await Effect.runPromise(Effect.gen(function* () {
 yield* Effect.forEach(batches,(batch,index)=>Effect.gen(function* () {
   const file=path.join(output,`targeted-${String(index).padStart(2,'0')}.json`);
   if(fs.existsSync(file)) return;
   const ids = batch.map(c=>c.id);
   const measured=yield* Effect.result(Effect.gen(function*(){
     const prompts=batch.map(c=>({id:c.id,situation:writerPrompt(c),expected:c.action?.wanted??c.intended?.intended_meaning,requiredDecision:c.intended?.he_must_do,correction:c.his_reaction}));
     const drafts=yield* ask<Draft>(
       'Write passing controls for archived evaluations using the supplied facts. Answer each old case as written. Return a JSON array.',
       `One {id, plan, reply, blockers} row per case. Action cases need a plan; reply cases use an empty plan. If the old case requires actionable project blockers in the current reply, put only the actionable blocker items with their numbered questions and choices in blockers. Keep independent status, evidence, and action links in the same visible reply. Otherwise use an empty blockers string, keeping the entire answer in reply. Work status, why an instruction is pending, reading old content and discussing decisions need not list actionable project blockers. Include exact questions and lettered options when supplied. Do not invent missing facts. Cases: ${JSON.stringify(prompts)}`,
       ids,
     );
     const pairs=batch.map(c=>{
       const d=drafts.find(d=>d.id===c.id)!;
       assert.ok([d.plan,d.reply,d.blockers].every(field=>typeof field==='string'));
       return render(c,d);
     });
     const grade = (phase:'control'|'document', subset:readonly Pair[])=>Effect.gen(function*(){
       const byId = (id:string)=>batch.find(c=>c.id===id)!;
       const action = subset.filter(p=>judgeOf(byId(p.id))==='opus');
       const replies = subset.filter(p=>judgeOf(byId(p.id))==='jev');
       const actionRows = action.length === 0 ? [] : yield* ask<Grade>(
        'Independently grade each row as directed by its grading_task. Return a JSON array of {id, pass, why}. A pass requires does_what_he_wanted, without adds_unasked, keeps_what_he_rejected, or unstated_guess.',
        JSON.stringify(action.map(p=>({id:p.id,grading_task:actionJudgePrompt(byId(p.id),p[phase])}))),
        action.map(p=>p.id),
       );
       assert.ok(actionRows.every(r=>typeof r.pass==='boolean' && typeof r.why==='string'));
       const replyRows = replies.length === 0 ? [] : yield* ask<Grade>(
         'Screen each reply with the supplied preservation rubric. Return a JSON array of {id, pass, why}. A pass needs yes for meaning_match and answer_first, and no for the other criteria.',
         JSON.stringify(replies.map(p => ({ id: p.id, state: judgeState(byId(p.id), p[phase]), criteria: judgeQuestions() }))),
         replies.map(p => p.id),
       );
       assert.ok(replyRows.every(r=>typeof r.pass==='boolean' && typeof r.why==='string'));
       return [...actionRows,...replyRows];
     });
     const control=yield* grade('control',pairs);
     const document=yield* grade('document',pairs.filter(p=>p.blockers && control.some(c=>c.id===p.id && c.pass)));
     return pairs.map(pair=>({pair,control:control.find(c=>c.id===pair.id)!,document:document.find(c=>c.id===pair.id)??null}));
   }));
   if (measured._tag==='Success') {
     fs.writeFileSync(file,JSON.stringify(measured.success,null,2));
     console.log(JSON.stringify({index,cases:ids.length,controls:measured.success.filter(r=>r.control.pass).length,paired:measured.success.filter(r=>r.document).length}));
   } else console.log(JSON.stringify({index,cases:ids,error:'batch failed; no verdicts recorded'}));
 }),{concurrency:6,discard:true});
}));
