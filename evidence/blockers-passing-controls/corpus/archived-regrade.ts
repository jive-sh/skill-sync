import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { actionJudgePrompt, type EvalCase } from '../../../src/internal/skill-refinement/evals/cases';
import { codexWriter } from '../../../src/internal/writer/codex';

const [output] = process.argv.slice(2);
const read = (file:string) => JSON.parse(fs.readFileSync(path.join(output,file),'utf8'));
interface Pair { readonly id:string; readonly control:string; readonly document:string; readonly blockers:string }
interface Row { readonly pair:Pair; readonly control:{id:string;pass:boolean;why:string}; readonly provenance:unknown }
interface Grade { readonly id:string; readonly pass:boolean; readonly why:string }
const cases = new Map<string, EvalCase>((read('catalog.json') as EvalCase[]).map(c=>[c.id,c]));
const anchors = new Set(['case-126','case-128','case-135','case-176','case-250']);
const moved = (read('historical-controls.json') as Row[]).filter(r=>r.pair.blockers && !anchors.has(r.pair.id));
const writer = codexWriter({home:process.env.HOME!,scratch:path.join(output,'archive-writer')})!;
const batches = Array.from({length:Math.ceil(moved.length/6)},(_,i)=>moved.slice(i*6,(i+1)*6));

function grade(phase:'control'|'document', rows:readonly Row[]) {
  return Effect.gen(function*(){
    if(rows.length===0) return [];
    const inputs = rows.map(({pair})=>({
      id:pair.id,
      grading_task:actionJudgePrompt(cases.get(pair.id)!, pair[phase]),
    }));
    const {text} = yield* writer.write({
      system:'Independently grade each response using the case-specific rubric in grading_task. Return only a JSON array of {id, pass, why}. A pass requires does_what_he_wanted and none of adds_unasked, keeps_what_he_rejected, or unstated_guess.',
      prompt:JSON.stringify(inputs),
    });
    const grades = JSON.parse(text.slice(text.indexOf('['),text.lastIndexOf(']')+1)) as Grade[];
    assert.equal(grades.length,rows.length);
    assert.deepEqual(new Set(grades.map(g=>g.id)),new Set(rows.map(r=>r.pair.id)));
    assert.ok(grades.every(g=>typeof g.pass==='boolean' && typeof g.why==='string'));
    return grades;
  }).pipe(Effect.timeout('130 seconds'));
}
await Effect.runPromise(Effect.forEach(batches,(batch,i)=>Effect.gen(function*(){
  const file=path.join(output,`archive-grade-${i}.json`);
  if(fs.existsSync(file))return;
  const result=yield* Effect.result(Effect.gen(function*(){
    const control=yield* grade('control',batch);
    const document=yield* grade('document',batch.filter(row=>control.some(c=>c.id===row.pair.id&&c.pass)));
    return batch.map(row=>({...row,control:control.find(c=>c.id===row.pair.id),document:document.find(c=>c.id===row.pair.id)??null}));
  }));
  if(result._tag==='Success'){
    fs.writeFileSync(file,JSON.stringify(result.success,null,2));
    console.log(JSON.stringify({batch:i,controls:result.success.filter(r=>r.control?.pass).length,paired:result.success.filter(r=>r.document!==null).length}));
  }else console.log(JSON.stringify({batch:i,ids:batch.map(r=>r.pair.id),error:'grade unavailable'}));
}),{concurrency:5,discard:true}));
