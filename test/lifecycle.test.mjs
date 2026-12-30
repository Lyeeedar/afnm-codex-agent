import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {main} from '../src/run.mjs';
import {readState} from '../src/core.mjs';
const exec=promisify(execFile);
test('issue -> immediate PR -> saved session -> followup -> rebased same PR',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'codex-test-'));
  const oldEnv={...process.env}, oldFetch=global.fetch;
  const remote=join(temp,'org','repo.git'), seed=join(temp,'seed'), bin=join(temp,'bin');
  const git=async(cwd,...args)=>(await exec('git',args,{cwd})).stdout.trim();
  let pr=null, sessions=0, turn=0, requests=[], failTurn=false, failEvidence=false, rateLimitOnce=true,disconnectOnce=true,streamConnections=0;
  const turnStates=new Map();
  let agent,issueLabels=[];
  const updates=[];
  try {
    await mkdir(join(temp,'org'));await mkdir(seed);await mkdir(bin);
    await git(temp,'init','--bare',remote);await git(temp,'--git-dir='+remote,'config','uploadpack.allowFilter','true');await git(seed,'init','-b','main');
    await git(seed,'config','user.name','Test');await git(seed,'config','user.email','test@example.com');
    await writeFile(join(seed,'base.txt'),'base');await git(seed,'add','.');await git(seed,'commit','-m','base');
    await git(seed,'remote','add','origin',remote);await git(seed,'push','origin','main');
    await writeFile(join(bin,'docker'),`#!/usr/bin/env node
const fs=require('fs');const cp=require('child_process');const args=process.argv.slice(2);
fs.appendFileSync(process.env.TEST_DOCKER_LOG,args[0]+'\\n');
if(args[0]==='save') fs.writeFileSync(args[args.indexOf('-o')+1],'test image');
if(args[0]==='run') {
 const mount=args[args.indexOf('--mount')+1];const dir=mount.split('source=')[1].split(',target=')[0];
 fs.writeFileSync(dir+'/implemented.txt','implemented');
 const output=args.find(arg=>arg.includes('target=/agent-output'))?.split('source=')[1].split(',target=')[0];
 if(output)fs.writeFileSync(output+'/result.png',Buffer.from([137,80,78,71,13,10,26,10,1]));
 if(fs.existsSync(dir+'/.git/rebase-merge')) {
   for(const args of [['add','implemented.txt'],['rebase','--continue']]) {const result=cp.spawnSync('git',args,{cwd:dir,env:{...process.env,GIT_EDITOR:'true'}});if(result.status!==0)process.exit(result.status);}
 }
 if(fs.existsSync(dir+'/src/translations/0.ru.json'))fs.writeFileSync(dir+'/src/translations/0.ru.json',JSON.stringify({format:'afnm-translations',version:2,entries:{locations:{Registry:'fixed'}}}));
 const timer=setInterval(()=>{if(fs.existsSync(process.env.TEST_STOP)){clearInterval(timer);process.exit(0);}},10);
} else if(args[0]==='stop') fs.writeFileSync(process.env.TEST_STOP,'stop');
else if(args[0]==='exec') {
 if(args[1]!=='--workdir' || args[2]!=='/workspace' || args.slice(4).join(' ')!=='npm run translations -- verify')process.exit(1);
}
`,{mode:0o755});
    // Fake docker needs a stop marker but executor receives only selected environment.
    const dockerText=await readFile(join(bin,'docker'),'utf8');
    await writeFile(join(bin,'docker'),dockerText.replaceAll('process.env.TEST_STOP',JSON.stringify(join(temp,'stop'))).replaceAll('process.env.TEST_DOCKER_LOG',JSON.stringify(join(temp,'docker.log'))),{mode:0o755});
    Object.assign(process.env,{PATH:bin+':'+oldEnv.PATH,RUNNER_TEMP:temp,GITHUB_REPOSITORY:'org/repo',GITHUB_API_URL:'https://github.example',GITHUB_SERVER_URL:'file://'+temp,GITHUB_RUN_ID:'1',GITHUB_RUN_ATTEMPT:'1',GITHUB_ACTION_PATH:join(temp,'action'),GITHUB_EVENT_PATH:join(temp,'event.json'),GITHUB_EVENT_NAME:'issues',INPUT_GITHUB_TOKEN:'gh-test',INPUT_OPENAI_API_KEY:'ai-test',INPUT_OPENAI_EXECUTOR_API_KEY:'executor-test',INPUT_EXECUTOR_IMAGE:'',EXECUTOR_CACHE_DIRECTORY:join(temp,'executor-cache'),INPUT_STATUS_INTERVAL:'3600'});
    process.env.INPUT_GITHUB_EVIDENCE_REPOSITORY='org/evidence';
    global.fetch=async(url, options={})=>{
      const u=new URL(url), path=u.pathname, body=options.body && JSON.parse(options.body);
      requests.push({path,method:options.method,body});
      if(path.startsWith('/repos/org/evidence/')) {
        if(failEvidence)return new Response('',{status:403});
        return Response.json({sha:'evidence-object'});
      }
      if(u.hostname==='api.openai.com') {
        if(path.endsWith('/turns'))return Response.json({data:Array.from({length:turn},(_,i)=>({id:'turn_'+(i+1),subagent_id:null,status:turnStates.get(i+1) ?? 'in_progress',usage:{input_tokens:100,output_tokens:20,total_tokens:120}})),has_more:false});
        if(path.endsWith('/items'))return Response.json({data:[{type:'message',id:'msg'+turn,turn_id:'turn_'+turn,role:'assistant',status:'completed',content:[{type:'output_text',text:'Implemented and validated.'}]}],has_more:false});
        if(path.endsWith('/events') && u.search) {
          streamConnections++;let timer;
          return new Response(new ReadableStream({start(controller){timer=setTimeout(()=>{const limited=rateLimitOnce;rateLimitOnce=false;const status=(failTurn||limited)?'failed':'completed';turnStates.set(turn,status);const events=[{type:'agent.session.requires_action',required_action:{type:'environment_connection'}},{type:'agent.session.environment.connected'},{type:'agent.session.turn.output_text.done',item_id:'msg'+turn,output_index:0,content_index:0,text:'Implemented and validated.'},{type:'agent.session.turn.'+status,turn:{id:'turn_'+turn,subagent_id:null,error:limited?{message:"You've exceeded the rate limit. Please slow down and try again later.",code:'rate_limit_exceeded'}:failTurn?{message:'simulated agent failure'}:undefined}}];if(!limited && disconnectOnce){disconnectOnce=false;events.pop();}controller.enqueue(new TextEncoder().encode(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')));controller.close();},200);},cancel(){clearTimeout(timer);}}));
        }
        if(path.endsWith('/events')) {turn++;return Response.json({});}
        if(path==='/v1/agents/sessions') {sessions++;agent=body.agent;}
        if(path==='/v1/agents/sessions/sess_1' && options.method==='POST') {
          updates.push(body.agent);agent={...agent,...body.agent};
        }
        return Response.json({id:'sess_1',agent,status:'idle',environment:{id:'env_1',type:'self_hosted',workspace_directory:'/workspace',remote_url:'https://api.openai.com/v1/agents/api'},usage:{input_tokens:100,output_tokens:20,total_tokens:120}});
      }
      const prefix='/repos/org/repo';
      if(path.includes('/collaborators/')) return Response.json({permission:'admin'});
      if(path===prefix+'/pulls' && options.method==='GET') return Response.json(pr ? [pr]:[]);
      if(path===prefix+'/git/ref/heads/main') return Response.json({object:{sha:await git(seed,'rev-parse','main')}});
      if(path===prefix+'/git/ref/heads/codex%2Fissue-7') return Response.json({object:{sha:await git(temp,'--git-dir='+remote,'rev-parse','codex/issue-7')}});
      if(path.startsWith(prefix+'/git/commits/') ) return Response.json({tree:{sha:await git(seed,'rev-parse','main^{tree}')}});
      if(path===prefix+'/git/commits') {
        const sha=(await exec('git',['-C',seed,'commit-tree',body.tree,'-p',body.parents[0],'-m',body.message])).stdout.trim();
        await git(seed,'push','origin',`${sha}:refs/heads/codex/issue-7`);return Response.json({sha});
      }
      if(path===prefix+'/git/refs') return Response.json({});
      if(path===prefix+'/pulls' && options.method==='POST') {pr={...body,number:9,state:'open',node_id:'PR_9',html_url:'https://github.com/org/repo/pull/9',head:{ref:body.head,repo:{full_name:'org/repo'}},base:{ref:body.base}};return Response.json(pr);}
      if(path===prefix+'/pulls/9') {if(options.method==='PATCH')Object.assign(pr,body);return Response.json(pr);}
      if(path===prefix+'/issues/7') return Response.json({title:'Task',body:'Implement task',labels:issueLabels});
      if(path.endsWith('/comments') || path.endsWith('/reviews')) return Response.json([]);
      if(path==='/graphql') {pr.draft=false;return Response.json({data:{}});}
      throw new Error('Unexpected mocked request '+path);
    };
    await writeFile(process.env.GITHUB_EVENT_PATH,JSON.stringify({sender:{type:'User',login:'owner'},action:'labeled',label:{name:'codex'},issue:{number:7,title:'Task',body:'Implement task'},repository:{default_branch:'main'}}));
    const waits=[];await main({retrySleep:async ms=>waits.push(ms)});
    assert.equal(waits.length,2);assert.equal(waits[1],1000);
    assert.equal(streamConnections,3);
    assert.ok(requests.filter(r=>r.path.endsWith('/events') && r.body?.events?.[0]?.input).every(r=>r.body.events[0].input[0].content[0].text.includes('translation-pipeline/raw/<language>.json')));
    assert.equal(requests.filter(r=>r.path.endsWith('/events') && r.body?.events?.[0]?.type==='agent.session.input.cancel').length,0);
    assert.equal(sessions,1);
    assert.equal(turn,2);
    assert.match(pr.body,/240 total/);assert.match(pr.body,/~\$0.000040 USD/);assert.equal(readState(pr.body).runs.length,1);
    assert.equal(pr.title,'Task');assert.equal(pr.draft,false);assert.equal(readState(pr.body).sessionId,'sess_1');
    assert.match(pr.body,/raw\.githubusercontent\.com\/org\/evidence\/evidence-object\/images\/result\.png/);
    assert.equal(await git(seed,'ls-remote','origin','codex/issue-7').then(s=>s.length>0),true);
    const createPR=requests.findIndex(r=>r.path.endsWith('/pulls') && r.method==='POST');
    const createSession=requests.findIndex(r=>r.path==='/v1/agents/sessions');assert.ok(createPR<createSession);
    // Advance main between turns: the second execution must incorporate it.
    // Migrating the catalogue must also replace the old instructions in the saved session.
    await mkdir(join(seed,'src','translations'),{recursive:true});
    await writeFile(join(seed,'src','translations','metadata.json'),JSON.stringify({format:'afnm-translation-metadata',version:2,entries:{}}));
    await writeFile(join(seed,'src','translations','ru.json'),JSON.stringify({format:'afnm-translations',version:2,entries:{},parts:['0.ru.json']}));
    await writeFile(join(seed,'src','translations','0.ru.json'),JSON.stringify({format:'afnm-translations',version:2,entries:{locations:{Registry:'old'}}}));
    await writeFile(join(seed,'new-base.txt'),'new base');await git(seed,'add','.');await git(seed,'commit','-m','advance main and migrate translations');await git(seed,'push','origin','main');
    await rm(join(temp,'stop'));
    Object.assign(process.env,{GITHUB_RUN_ID:'2',GITHUB_EVENT_NAME:'issue_comment'});
    issueLabels=[{name:'agent-high'}];
    await writeFile(process.env.GITHUB_EVENT_PATH,JSON.stringify({sender:{type:'User',login:'owner'},action:'created',issue:{number:9,pull_request:{}},comment:{body:'@agent continue'}}));
    await main();
    assert.deepEqual(updates,[{model:'gpt-6.3-astra',reasoning:{effort:'low'}}]);
    assert.deepEqual(readState(pr.body).runs.map(run=>run.model),['gpt-6-luna','gpt-6.3-astra']);
    assert.equal(sessions,1);assert.equal(turn,3);assert.equal(readState(pr.body).runs.length,2);assert.equal(pr.number,9);assert.equal(pr.title,'Task');
    const resumedPrompt=requests.filter(r=>r.path.endsWith('/events') && r.body?.events?.[0]?.input).at(-1).body.events[0].input[0].content[0].text;
    assert.match(resumedPrompt,/Current AFNM grouped/);assert.match(resumedPrompt,/supersede/);
    assert.doesNotMatch(resumedPrompt,/is the editable source|needs a corresponding update/);
    assert.deepEqual(readState(pr.body).runs.map(run=>run.usage.total_tokens),[240,120]);
    await git(seed,'fetch','origin','codex/issue-7');
    assert.equal(await git(seed,'show','FETCH_HEAD:new-base.txt'),'new base');
    assert.equal(await git(seed,'show','FETCH_HEAD:implemented.txt'),'implemented');
    assert.equal(JSON.parse(await git(seed,'show','FETCH_HEAD:src/translations/0.ru.json')).entries.locations.Registry,'fixed');
    assert.equal(requests.filter(r=>r.path.endsWith('/pulls') && r.method==='POST').length,1);
    // A real conflicting rebase is left for the same agent to resolve.
    await writeFile(join(seed,'implemented.txt'),'base changed the same file');await git(seed,'add','.');await git(seed,'commit','-m','conflicting main change');await git(seed,'push','origin','main');
    await rm(join(temp,'stop'));process.env.GITHUB_RUN_ID='3';
    await main();
    assert.equal(sessions,1);assert.equal(turn,4);
    assert.equal(updates.length,1);
    assert.equal(readState(pr.body).runs.at(-1).model,'gpt-6.3-astra');
    const conflictRequest=requests.filter(r=>r.path.endsWith('/events') && r.body?.events?.[0]?.input).at(-1);
    assert.match(conflictRequest.body.events[0].input[0].content[0].text,/has conflicts you MUST resolve/);
    await git(seed,'fetch','origin','codex/issue-7');
    assert.equal(await git(seed,'show','FETCH_HEAD:implemented.txt'),'implemented');
    // Failed root turns must never be marked completed or pushed.
    const beforeFailure=await git(seed,'rev-parse','FETCH_HEAD');
    issueLabels=[];
    failTurn=true;failEvidence=true;await rm(join(temp,'stop'));process.env.GITHUB_RUN_ID='4';
    await assert.rejects(main(),/simulated agent failure/);
    assert.equal(updates.length,2);
    assert.deepEqual(updates[1],{model:'gpt-6-luna',reasoning:{effort:'medium'}});
    assert.equal(pr.title,'[ERROR] Task');assert.match(pr.body,/simulated agent failure/);
    assert.match(pr.body,/Inline screenshot publishing failed/);
    await git(seed,'fetch','origin','codex/issue-7');assert.equal(await git(seed,'rev-parse','FETCH_HEAD'),beforeFailure);
    assert.equal(readState(pr.body).sessionId,'sess_1');
    // Evidence failure after a successful turn must also fail the workflow,
    // after saving the PR status and keeping the screenshot artifact available.
    failTurn=false;await rm(join(temp,'stop'));process.env.GITHUB_RUN_ID='5';
    process.env.GITHUB_OUTPUT=join(temp,'outputs');process.env.GITHUB_STEP_SUMMARY=join(temp,'summary');
    await assert.rejects(main(),/Inline screenshot publishing failed: API POST .* failed \(403\)/);
    assert.equal(pr.title,'[ERROR] Task');assert.match(pr.body,/Screenshots remain available in the workflow artifact/);
    assert.equal(readState(pr.body).runs.at(-1).phase,'error');
    assert.match(await readFile(process.env.GITHUB_OUTPUT,'utf8'),/screenshot-directory=/);
    assert.match(await readFile(process.env.GITHUB_STEP_SUMMARY,'utf8'),/Codex \*\*error\*\*/);
    const dockerCommands=(await readFile(join(temp,'docker.log'),'utf8')).trim().split('\n');
    assert.equal(dockerCommands.filter(c=>c==='build').length,1);
    assert.equal(dockerCommands.filter(c=>c==='save').length,1);
    assert.equal(dockerCommands.filter(c=>c==='load').length,4);
    assert.equal(dockerCommands.filter(c=>c==='exec').length,3,'changed grouped stores are verified inside the executor');

  } finally {global.fetch=oldFetch;for(const key of Object.keys(process.env)) if(!(key in oldEnv))delete process.env[key];Object.assign(process.env,oldEnv);await rm(temp,{recursive:true,force:true});}
});

