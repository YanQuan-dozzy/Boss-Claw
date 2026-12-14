import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from './server.mjs';
import { listenLocal } from './local-control.mjs';
import { writeFile } from 'node:fs/promises';

const entry = fileURLToPath(new URL('../../mcp/bossclaw-mcp/bin/bossclaw-web.mjs',import.meta.url));
async function client(dir,method,params={}) {
  const child = spawn(process.execPath,[entry],{env:{BOSSCLAW_DATA_DIR:dir},timeout:8000});
  const finished = new Promise((ok,fail) => {child.once('error',fail);child.once('close',ok);});
  let stdout='',stderr='';
  child.stdout.on('data',b=>{stdout+=b;});
  child.stderr.on('data',b=>{stderr+=b;});
  child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n');
  assert.equal(await finished,0,stderr);
  assert.ok(!stderr.includes('private-fixture'));
  const reply=JSON.parse(stdout);
  assert.equal(reply.id,1);
  return reply;
}
const invoke = async (dir,name,args={}) => {
  const reply=await client(dir,'tools/call',{name:'bossclaw_web_'+name,arguments:args});
  assert.equal(reply.error,undefined);
  return reply.result;
};
async function workspace(t,enabled=true) {
  const dir=await mkdtemp(join(tmpdir(),'bc-mcp-test-'));
  const open=()=>serve({origin:'http://127.0.0.1',port:0,dataDir:dir, password:randomUUID(),localControl:enabled});
  let service=await open();
  t.after(async()=>{await service?.close();await rm(dir,{recursive:true,force:true});});
  return {dir,async restart(){await service.close();service=await open();}};
}

test('recover a socket after an abrupt exit without removing a live socket or regular file',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'bc-socket-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const path = join(dir,'agent.sock');
  const child = spawn(process.execPath,['-e',"require('node:net').createServer().listen(process.argv[1],()=>process.exit(0))",path],{timeout:5000});
  assert.equal(await new Promise(resolve => child.on('exit',resolve)),0);
  assert.ok((await stat(path)).isSocket());
  const close = await listenLocal(dir,async()=>({ok:true}));
  try { await assert.rejects(listenLocal(dir,async()=>({})),/already running/); }
  finally { await close(); }
  await writeFile(path,'keep');
  await assert.rejects(listenLocal(dir,async()=>({})),/Unexpected agent socket/);
  assert.equal(await readFile(path,'utf8'),'keep');
});

test('Web MCP is opt-in and has no desktop or send operations',async t=>{
  const {dir}=await workspace(t,false);
  await assert.rejects(stat(join(dir,'agent.sock')),{code:'ENOENT'});
  assert.equal((await invoke(dir,'status')).isError,true);
  const init=await client(dir,'initialize',{protocolVersion:'2025-06-18'});
  assert.ok(init.result.capabilities.tools);
  const list=await client(dir,'tools/list');
  const names=list.result.tools.map(item=>item.name);
  assert.equal(names.length,9);
  assert.ok(names.every(n=>n.startsWith('bossclaw_web_') && !/send|apply|deliver/.test(n)));
  assert.ok((await client(dir,'tools/call',{name:'bossclaw_agent_send',arguments:{}})).error);
});

test('stdio client uses private socket, rejects stale edits and restores a snapshot in a new workspace',async t=>{
  const {dir,restart}=await workspace(t);
  assert.equal((await stat(join(dir,'agent.sock'))).mode & 0o777,0o600);
  const call=(name,args)=>invoke(dir,name,args);
  const text='private-fixture 测试工程师，工作经历包括开发平台、组织评审和持续交付。掌握 React 与 TypeScript。';
  assert.equal((await call('status')).structuredContent.revision,0);
  const first=(await call('set_resume',{revision:0,text})).structuredContent;
  assert.equal(first.chars,text.length);
  assert.equal((await call('set_resume',{revision:0,text})).structuredContent.error,'stale');
  assert.equal((await call('set_resume',{revision:1,text:'replacement'})).structuredContent.error,'replace_required');
  const saved=(await call('backup')).structuredContent;
  assert.equal(saved.revision,1);
  await restart();
  assert.equal((await call('status')).structuredContent.resumeChars,text.length);
  const restored=await workspace(t);
  await copyFile(join(dir,'backups',saved.name),join(restored.dir,'state.json'));
  await restored.restart();
  const status=await invoke(restored.dir,'status');
  assert.equal(status.structuredContent.resumeChars,text.length);
  assert.equal(status.structuredContent.delivery,false);
  assert.ok(!JSON.stringify(status).includes('private-fixture'));
  for (const name of ['profile','backup']) assert.equal((await call('schedules')).structuredContent[name].enabled,false);
});

test('MCP profile and match use the analysis worker and the review queue without network',async t=>{
  for (const k of Object.keys(process.env).filter(k=>k.startsWith('BOSSCLAW_LLM_'))) delete process.env[k];
  const {dir}=await workspace(t);
  const call=async (name,args)=>(await invoke(dir,name,args)).structuredContent;
  const wait=async id=>{
    for(let n=0;n<40;n++){
      const progress=await call('task',{id});
      if(progress.state!=='running')return progress;
      await delay(100);
    }
    throw Error('worker did not finish');
  };
  const {revision}=await call('set_resume',{revision:0,text:'private-fixture 候选人，工作经历：从事全栈开发工作五年，熟悉 TypeScript、React、Node.js 与数据库开发。'});
  const built=await wait((await call('rebuild_profile',{revision})).id);
  assert.equal(built.state,'done');
  const result=await call('profile');
  assert.equal(result.profile.generation.mode,'local-fallback');
  const fixture=JSON.parse(await readFile(new URL('./fixtures/boss-job.json',import.meta.url),'utf8'));
  const job={...fixture.fields,url:fixture.url};
  const scored=await wait((await call('match',{revision:built.committed,job})).id);
  assert.equal(scored.state,'done');
  const jobs=await call('jobs');
  assert.equal(jobs.total,1);
  assert.equal(jobs.items[0].score,52);
  assert.equal(jobs.items[0].status,'skipped');
  assert.equal(jobs.items[0].review,false);
  assert.match(jobs.items[0].reason,/未达入队门槛 60/);
  assert.equal(jobs.items[0].company,job.company);
  assert.equal((await wait((await call('match',{revision:scored.committed,job})).id)).error,'duplicate');
  const retryId = jobs.items[0].id;
  assert.equal((await call('match',{revision:scored.committed,job,retryId})).error,'invalid');
  const retry = await wait((await call('match',{revision:scored.committed,retryId})).id);
  assert.equal(retry.state,'done');
  const after = await call('jobs');
  assert.equal(after.total,1);
  assert.equal(after.items[0].id,retryId);
  assert.equal(after.items[0].status,'skipped');
  assert.equal(after.items[0].reason,jobs.items[0].reason);
});
