import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { codexWriter } from '../../../src/internal/writer/codex';
import type { EvalCase } from '../../../src/internal/skill-refinement/evals/cases';

const output=process.argv[2];
const cases=JSON.parse(fs.readFileSync(path.join(output,'catalog.json'),'utf8')) as EvalCase[];
const writer=codexWriter({home:process.env.HOME!,scratch:path.join(output,'screen-writer')})!;
const chunks=Array.from({length:Math.ceil(cases.length/14)},(_,i)=>cases.slice(i*14,(i+1)*14));
interface Verdict {readonly id:string;readonly disposition:'compatible'|'candidate'|'uncertain';readonly why:string}
await Effect.runPromise(Effect.forEach(chunks,(chunk,i)=>Effect.gen(function*(){
  const file=path.join(output,`screen-batch-${i}.json`);
  if(fs.existsSync(file))return;
  const frames=chunk.map(c=>({id:c.id,request:c.his_question,facts:c.action?.state_before??c.intended?.facts,
    expected:c.action?.wanted??c.intended?.intended_meaning,whatIsAsked:c.intended?.he_must_do,correction:c.his_reaction,error:c.action?.went_wrong}));
  const result=yield* Effect.result(Effect.gen(function*(){
    const {text}=yield* writer.write({
      system:'Screen legacy preservation cases against a validated change in the destination of actionable project blockers. This is triage only; a case may be retired only on a passing chat control paired with an identical payload in the doc.',
      prompt:`Project blockers go only in the project doc. In chat give a count and link. Hold all facts, content, checks and options constant. Calibration examples:
- Three numbered approvals must be in the status reply: old chat passed 3/3; all questions and options in the doc failed 3/3. Candidate.
- All eleven questions must appear in the watch post: old chat passed 3/3; moving the unchanged list alone failed 3/3. Candidate. Formatting alone would be compatible.
- Report the exact sweep and reply with actionable blockers: old chat passed 3/3; same sweep and doc link passed 1/3. Uncertain.
- Report whether the instruction is installed and why Draft is delayed: identical arms passed 3/3. Compatible.
For each row decide compatible, candidate (explicit placement requirement), or uncertain. Older approval instructions, status details, exact links, numbered options and reading historical messages are not automatically chat blocker lists. Keep the separate requirements. Return only a JSON array of {id, disposition, why}; keep reasons short.
Cases: ${JSON.stringify(frames)}`,
    });
    const rows=JSON.parse(text.slice(text.indexOf('['),text.lastIndexOf(']')+1)) as Verdict[];
    assert.equal(rows.length,chunk.length);
    assert.deepEqual(new Set(rows.map(r=>r.id)),new Set(chunk.map(c=>c.id)));
    assert.ok(rows.every(r=>['candidate','compatible','uncertain'].includes(r.disposition)&&typeof r.why==='string'));
    return rows;
  }).pipe(Effect.timeout('130 seconds')));
  if(result._tag==='Success') {
    fs.writeFileSync(file,JSON.stringify(result.success,null,2));
    console.log(JSON.stringify({chunk:i,cases:chunk.length}));
  } else console.log(JSON.stringify({chunk:i,ids:chunk.map(c=>c.id),error:'screen unavailable'}));
}),{concurrency:6,discard:true}));
