const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const {parseFile}=require('./model');
function apiFixture(notes,f) {
 const observation={providerEpoch:'test',revision:1,generation:1,scopeRevision:1,semanticsRevision:1};
 const ok=value=>({ok:true,value});
 return {getApi(version, options) {
  assert.equal(version,1);
  assert.equal(options.consumerId,'abyss-notifications');
  let listener;
  return ok({
   info:{pluginVersion:'2.4.3',limits:{maxPageSize:2}},
   subscribe(fn){listener=fn;fn({...observation,lifecycle:'ready'});return ok(()=>{f.unsubscribed=(f.unsubscribed||0)+1;});},
   dispose(){f.disposed=(f.disposed||0)+1;},
   ready:async()=>ok({...observation,lifecycle:'ready'}),
   tasks:{list:async ({limit,cursor})=>{
    if(cursor&&f.apiError)return {ok:false,error:{code:f.apiError}};
    const items=[...notes.values()].flatMap(note=>{
     const parents=[];
     return parseFile(note.text,note.path).map(row=>{
      const depth=row.rawLine.match(/^\s*/)[0].length;
      while(parents.length&&parents.at(-1).depth>=depth)parents.pop();
      const target=note.path+':'+row.line,parentTarget=parents.at(-1)?.target;
      parents.push({depth,target});
      return {target,parentTarget,source:{path:note.path,line:row.line},title:row.title,
       status:row.done?'done':'open',tags:row.rawLine.match(/#[\p{L}\p{N}_/-]+/gu)||[],
       dates:{due:row.dueDate||undefined,start:row.startDate||undefined,scheduled:row.scheduledDate||undefined,
        completion:row.completed||undefined,created:row.created||undefined},
       time:row.time||undefined,durationMinutes:row.duration,recurrence:row.repeatText};
     });
    }).filter(task=>!f.omit?.(task)).map(task=>f.apiOverride?.(task)||task);
    const start=Number(cursor)||0,next=start+limit;
    if(cursor&&f.apiChanges)listener({...observation,revision:2,lifecycle:'ready'});
    return ok({...observation,items:items.slice(start,next),nextCursor:next<items.length?String(next):undefined});
   }}
  });
 }};
}
async function fixture(platform={},mode='desktop'){
 const notes=new Map(),events=new Map(),commands=new Map(),timers=new Map(),intervals=new Map(),collections={reminders:'https://dav.test/r/',calendar:'https://dav.test/c/'},objects={reminders:new Map(),calendar:new Map()},notices=[],stats={reads:0,noteWrites:0,settingsWrites:0,serverWrites:0,checks:0};let seq=1;
 const local=new Map();
 const f={notes,events,commands,timers,intervals,collections,objects,notices,stats,local,fail:false,inject:null};
 class Client{async ensure(){stats.checks++;if(f.fail)throw Error('Offline');if(f.inject){const fn=f.inject;f.inject=null;await fn();}return collections;}async index(url){return new Map([...objects[url===collections.reminders?'reminders':'calendar']].map(([h,v])=>[h,v.etag]));}async mutation(method,url,body,etag){stats.serverWrites++;const rows=objects[url.startsWith(collections.reminders)?'reminders':'calendar'];assert.equal(rows.get(url)?.etag,etag);if(method==='DELETE')rows.delete(url);else rows.set(url,{etag:'"'+(++seq)+'"',body});return rows.get(url)?.etag||'';}}
 const initial={namespace:'a'.repeat(32),devices:mode,enabled:true,server:'https://dav.test/',user:'test',password:'test-password',state:{},delaySeconds:0,pollSeconds:300,timezone:'Europe/Moscow',leadMinutes:0,exclude:'periodic/tasks.md'};
 let stored=structuredClone(initial);
 class Plugin{async loadData(){return structuredClone(stored);}async saveData(v){stats.settingsWrites++;stored=structuredClone(v);}addSettingTab(){}addCommand(c){commands.set(c.id,c);}registerEvent(){}registerDomEvent(){}registerInterval(){}registerEditorExtension(){}}
 const setTimeout=(fn,ms)=>{const id=++seq;timers.set(id,{fn,ms});return id;},clearTimeout=id=>timers.delete(id),setInterval=(fn,ms)=>{const id=++seq;intervals.set(id,{fn,ms});return id;},clearInterval=id=>intervals.delete(id);
 const context={module:{exports:{}},Date,Intl,URL,TextEncoder,Uint8Array,crypto:require('node:crypto').webcrypto,setTimeout,clearTimeout,setInterval,clearInterval,document:{hidden:false},require:name=>{if(name==='obsidian')return{Plugin,PluginSettingTab:class{},Modal:class{},Platform:platform,Notice:class{constructor(s){notices.push(s);}},requestUrl:async()=>({status:200})};if(name==='@codemirror/view')return{ViewPlugin:{fromClass:()=>({})}};if(name==='./transport')return{Transport:Client};if(name==='./marker-ui')return{installAbyssMarkerHider:()=>()=>{}};return require(name);}};
 vm.runInNewContext(fs.readFileSync(__dirname+'/main.source.js','utf8'),context);f.plugin=new context.module.exports();f.context=context;
 f.add=(path,text)=>{const note={path,extension:'md',text,stat:{mtime:++seq,size:text.length}};notes.set(path,note);return note;};
 f.edit=(note,text)=>{note.text=text;note.stat={mtime:++seq,size:text.length};events.get('modify')?.(note);};
 f.plugin.app={plugins:{enabledPlugins:new Set(),plugins:{'abyss-tasks':apiFixture(notes,f)}},
  loadLocalStorage:key=>local.get(key),saveLocalStorage:(key,value)=>local.set(key,structuredClone(value)),
  vault:{configDir:'.obsidian',getName:()=> 'Work',getMarkdownFiles:()=>[...notes.values()],getAbstractFileByPath:p=>notes.get(p),read:async n=>{stats.reads++;return n.text;},process:async(n,fn)=>{stats.noteWrites++;f.edit(n,fn(n.text));},on:(name,fn)=>events.set(name,fn),adapter:{exists:async()=>false,read:async()=>'',write:async()=>{}}},workspace:{onLayoutReady:fn=>fn()}};f.plugin.manifest={dir:'.obsidian/plugins/abyss-notifications'};await f.plugin.onload();return f;
}
let n=0;async function test(name,fn){await fn();console.log('OK '+name);n++;}
(async()=>{
 for(const [name,platform,mobile] of [['PC',{},false],['iOS',{isMobileApp:true,isIosApp:true},true],['Android',{isMobileApp:true,isAndroidApp:true},true]])for(const mode of ['mobile','desktop','both'])await test(name+' / '+mode+' has one writer, including manual mode',async()=>{
  const f=await fixture(platform,mode),p=f.plugin;
  const selected=mode==='mobile'?'mobile':'desktop',writer=selected===(mobile?'mobile':'desktop');
  assert.equal(p.settings.devices,selected);
  assert.equal(p.allowed(),writer);
  assert.equal(f.intervals.size,writer?1:0);
  f.add('note.md','- [ ] #task/inbox Test ⏰ 13:00 📅 2026-11-15');
  await p.sync();
  assert.equal(f.stats.serverWrites,writer?1:0,p.phase);
  p.settings.enabled=false;
  f.add('manual.md','- [ ] #task/inbox Manual 📅 2026-11-16');
  await f.commands.get('sync').callback();
  assert.equal(f.objects.reminders.size,writer?2:0);
  assert.equal(f.stats.noteWrites,writer?2:0);
  p.onunload();
  assert.equal(f.intervals.size,0);
 });
 await test('uses the API fields, retains an existing UID, records outcomes locally',async()=>{
  const f=await fixture(),p=f.plugin,id='b'.repeat(32);
  const note=f.add('note.md','- [ ] Test 📅 2026-11-15 <!-- dav:'+id+' -->');
  f.apiOverride=task=>({...task,status:'done',title:'API title',tags:['#task/work'],
   time:'17:00',durationMinutes:30,dates:{due:'2026-11-16'}});
  await p.sync(true);
  const [[href,object]]=[...f.objects.calendar];
  assert.ok(href.endsWith('-'+id+'.ics'));
  assert.match(object.body,/SUMMARY:✅ API title/);
  assert.match(object.body,/20261116T173000/);
  assert.doesNotMatch(object.body,/VALARM/);
  assert.equal(f.stats.noteWrites+f.stats.settingsWrites,0);
  assert.ok(note.text.includes(id));
  assert.equal(f.local.get(p.journal.key).at(-1).status,'Обмен завершён');
  assert.equal(f.disposed,1);
  assert.equal(f.unsubscribed,1);
  assert.ok(f.local.get(p.checkpointKey).state['calendar:'+id]);
  p.onunload();
 });
 await test('ambiguous index lifecycle fails closed before touching CalDAV',async()=>{
  const f=await fixture(),p=f.plugin;
  const note=f.add('note.md','- [ ] #task/work Existing 📅 2026-11-15');
  await p.sync(true);
  const before=f.stats.serverWrites;
  f.add('two.md','- [ ] #task/work No 2 📅 2026-11-15\n- [ ] #task/work No 3 📅 2026-11-15');
  for(const code of ['STALE_CURSOR','INCOMPLETE_READ']){
   f.apiError=code;
   await p.sync(true);
   assert.equal(f.stats.serverWrites,before);
   assert.equal(p.journal.records.at(-1).status,'Обмен отложен');
  }
  f.apiError=null;
  f.apiChanges=true;
  await p.sync(true);
  assert.equal(f.stats.serverWrites,before);
  f.apiChanges=false;
  f.omit=task=>task.source.path===note.path;
  await p.sync(true);
  assert.equal(f.objects.reminders.size,3);
  assert.match(p.errors[0].message,/отсутствует в индексе/);
  delete p.app.plugins.plugins['abyss-tasks'];
  await p.sync(true);
  assert.equal(f.objects.reminders.size,3);
  assert.equal(p.journal.records.at(-1).status,'Ошибка обмена');
  p.onunload();
 });
 await test('repeated empty exchange reads no notes, rewrites no notes/settings/remote tasks',async()=>{const f=await fixture({},'both'),p=f.plugin;f.add('note.md','- [ ] #task/inbox Test ⏰ 13:00 📅 2026-11-15');await p.sync(true);const before={...f.stats};await p.sync(true);assert.equal(f.stats.reads,before.reads);assert.equal(f.stats.noteWrites,before.noteWrites);assert.equal(f.stats.settingsWrites,before.settingsWrites);assert.equal(f.stats.serverWrites,before.serverWrites);p.onunload();});
 await test('no import and no note rewrites after external tasks or edits',async()=>{const f=await fixture({},'both'),p=f.plugin,note=f.add('note.md','- [ ] #task/inbox Test ⏰ 13:00 📅 2026-11-15');await p.sync(true);const text=note.text;f.objects.reminders.set(f.collections.reminders+'native.ics',{etag:'"phone"',body:'Created on phone'});await p.sync(true);assert.equal(note.text,text);assert.equal(f.stats.noteWrites,1);assert.equal(f.objects.reminders.size,2);p.onunload();});
 await test('legacy plugin blocks automatic and manual exports before indexing/marking',async()=>{const f=await fixture({},'both'),p=f.plugin;f.add('note.md','- [ ] #task/inbox Test ⏰ 13:00 📅 2026-11-15');p.app.plugins.enabledPlugins.add('task-calendar-bridge');await p.sync(true);assert.equal(f.stats.noteWrites+f.stats.serverWrites+f.stats.reads,0);assert.match(p.phase,/старый/);p.onunload();});
 await test('offline edits wait, manual bypasses backoff and success reuses the same task',async()=>{const f=await fixture({},'both'),p=f.plugin,note=f.add('note.md','- [ ] #task/inbox Test ⏰ 13:00 📅 2026-11-15');f.fail=true;await p.sync();const withId=note.text;await p.sync();assert.equal(f.notices.length,0);assert.equal(f.stats.checks,1);assert.ok(p.retryAt>Date.now()+299000);await p.sync(true);assert.equal(f.stats.checks,2);assert.ok(p.retryAt>Date.now()+599000);f.fail=false;p.lastEdit=Date.now();p.settings.delaySeconds=5;await p.sync(true);assert.equal(p.retryAt,0);assert.equal(f.notices.length,2);assert.equal(note.text,withId);assert.equal(f.objects.reminders.size,1);assert.equal(f.stats.noteWrites,1);p.onunload();});
 await test('read failure aborts deletion; excluded and Syncthing conflict copies never enter snapshot',async()=>{const f=await fixture({},'both'),p=f.plugin;f.add('note.md','- [ ] #task/inbox Test ⏰ 13:00 📅 2026-11-15');f.add('periodic/tasks.md','- [ ] #task/inbox Ignored ⏰ 13:00 📅 2026-11-15');f.add('note.sync-conflict-X.md','- [ ] #task/inbox Ignored ⏰ 13:00 📅 2026-11-15');await p.sync(true);assert.equal(f.objects.reminders.size,1);f.add('broken.md','');p.app.vault.read=async()=>{throw Error('Read failure');};await p.sync(true);assert.equal(f.objects.reminders.size,1);p.onunload();});
 await test('concurrent local edit after snapshot blocks all remote writes',async()=>{const f=await fixture({},'both'),p=f.plugin,note=f.add('note.md','- [ ] #task/inbox Test ⏰ 13:00 📅 2026-11-15');f.inject=()=>f.edit(note,note.text.replace('Test','Edited'));await p.sync(true);assert.equal(f.stats.serverWrites,0);await p.sync(true);assert.match([...f.objects.reminders.values()][0].body,/SUMMARY:Edited/);p.onunload();});
 // Bundled mobile entry point must never ask Obsidian to load a local source file.
 await test('standalone bundle loads without Node or local module loader',()=>{const context={module:{exports:{}},require:name=>{assert.ok(!name.startsWith('.'));if(name==='obsidian')return{Plugin:class{},PluginSettingTab:class{},Modal:class{}};if(name==='@codemirror/view')return{};throw Error(name);}};vm.runInNewContext(fs.readFileSync(__dirname+'/main.js','utf8'),context);assert.equal(typeof context.module.exports,'function');});

 await test('untagged dated subtask publishes independently and parent receives comments after child',async()=>{const f=await fixture({},'both'),p=f.plugin,note=f.add('note.md','- [ ] #task/inbox Parent 📅 2026-11-15\n\t- > Description\n\t- [ ] Child ⏰ 13:00 ⏱️ 1h 📅 2026-11-15\n\t\t- 2026-11-13T16:00:00+03:00: Child comment\n\t- 2026-11-13T16:01:00+03:00: Parent comment');await p.sync(true);assert.equal(f.objects.reminders.size,1);assert.equal(f.objects.calendar.size,1);const parent=[...f.objects.reminders.values()][0].body,child=[...f.objects.calendar.values()][0].body;assert.match(parent,/DESCRIPTION:Description\\nParent comment/);assert.doesNotMatch(parent,/Child comment|obsidian:\/\/|URL:/);assert.match(child,/DESCRIPTION:Child comment/);assert.doesNotMatch(child,/Parent comment|URL:/);assert.equal(note.text.match(/<!-- dav:/g).length,2);const writes=f.stats.noteWrites;await p.sync(true);assert.equal(f.stats.noteWrites,writes);p.onunload();});

 await test('recurring completion with copied ID completes original, publishes next, and survives another completion',async()=>{const f=await fixture({},'both'),p=f.plugin,note=f.add('note.md','- [ ] #task/regular Repeat 🔁 every day 📅 2026-11-13');await p.sync(true);const oldText=note.text,oldId=oldText.match(/dav:([a-f0-9]{32})/)[1],oldUrl=[...f.objects.reminders.keys()][0];f.edit(note,oldText.replace('2026-11-13','2026-11-14')+'\n'+oldText.replace('[ ]','[x]')+' ✅ 2026-11-13');await p.sync(true);assert.equal(p.errors.length,0);assert.equal(f.objects.reminders.size,2);assert.match(f.objects.reminders.get(oldUrl).body,/STATUS:COMPLETED/);assert.doesNotMatch(f.objects.reminders.get(oldUrl).body,/RRULE:|VALARM/);assert.equal(note.text.match(new RegExp(oldId,'g')).length,1);const openUrl=[...f.objects.reminders.keys()].find(u=>u!==oldUrl),openLine=note.text.split('\n')[0];assert.match(f.objects.reminders.get(openUrl).body,/DUE;VALUE=DATE:20261114/);f.edit(note,openLine.replace('2026-11-14','2026-11-15')+'\n'+openLine.replace('[ ]','[x]')+' ✅ 2026-11-14\n'+note.text.split('\n')[1]);await p.sync(true);assert.equal(p.errors.length,0);assert.equal(f.objects.reminders.size,3);assert.match(f.objects.reminders.get(openUrl).body,/STATUS:COMPLETED/);const before={...f.stats};await p.sync(true);assert.equal(f.stats.serverWrites,before.serverWrites);assert.equal(f.stats.noteWrites,before.noteWrites);p.onunload();});
 await test('when-done and regular instances complete and reopen with correct alarm status',async()=>{for(const repeat of ['', ' 🔁 every day when done']){const f=await fixture({},'both'),p=f.plugin,note=f.add('note.md','- [ ] #task/regular Repeat'+repeat+' ⏰ 13:00 📅 2026-11-13');await p.sync(true);assert.equal(p.errors.length,0);const url=[...f.objects.reminders.keys()][0];if(repeat)assert.doesNotMatch(f.objects.reminders.get(url).body,/RRULE:/);f.edit(note,note.text.replace('[ ]','[x]')+' ✅ 2026-11-13');await p.sync(true);assert.match(f.objects.reminders.get(url).body,/STATUS:COMPLETED/);assert.doesNotMatch(f.objects.reminders.get(url).body,/VALARM/);f.edit(note,note.text.replace('[x]','[ ]'));await p.sync(true);assert.match(f.objects.reminders.get(url).body,/STATUS:NEEDS-ACTION/);assert.match(f.objects.reminders.get(url).body,/VALARM/);p.onunload();}});
 await test('manual sync reports partial success and preserves ambiguous copies while sending other tasks',async()=>{const f=await fixture({},'both'),p=f.plugin,id='b'.repeat(32);f.add('note.md','- [ ] #task/inbox Copy 📅 2026-11-13 <!-- dav:'+id+' -->\n- [ ] #task/inbox Copy 📅 2026-11-13 <!-- dav:'+id+' -->\n- [ ] #task/inbox Other 📅 2026-11-13');await f.commands.get('sync').callback();assert.equal(p.errors.length,2);assert.match(p.phase,/Частично/);assert.equal(f.objects.reminders.size,1);p.onunload();});
 await test('initially completed dated tasks receive an ID and are exported as completed',async()=>{const f=await fixture({isMobileApp:true,isIosApp:true},'mobile'),p=f.plugin,note=f.add('note.md','- [x] #task/inbox Done 📅 2026-11-13 ✅ 2026-11-13\n- [x] plain 📅 2026-11-13');await p.sync(true);assert.equal(f.objects.reminders.size,1);assert.equal(note.text.match(/<!-- dav:/g).length,1);assert.match([...f.objects.reminders.values()][0].body,/STATUS:COMPLETED/);const before={...f.stats};await p.sync(true);assert.equal(f.stats.serverWrites,before.serverWrites);assert.equal(f.stats.noteWrites,before.noteWrites);p.onunload();});
 await test('Abyss duration followed by priority: move the old reminder, complete past events and keep the next slot',async()=>{
  const f=await fixture({},'both'), p=f.plugin, marker=' <!-- dav:'+'c'.repeat(32)+' -->';
  const row=(box,date,time,duration)=>'- ['+box+'] Lesson #task/regular #category/study ⏰ '+time+' '+duration+'🔺 🔁 every day ➕ 2026-11-12 📅 '+date+marker+(box==='x'?' ✅ '+date:'');
  const note=f.add('daily.md',row(' ','2026-11-17','12:30',''));
  await p.sync(true);
  assert.equal(f.objects.reminders.size,1);
  f.edit(note,[row(' ','2026-11-19','12:25','⏱️ 30m '),row('x','2026-11-17','12:30','⏱️ 30m '),row('x','2026-11-16','12:30','⏱️ 30m ')].join('\n'));
  await p.sync(true);
  assert.equal(p.errors.length,0);
  assert.equal(f.objects.reminders.size,0);
  assert.equal(f.objects.calendar.size,3);
  const bodies=[...f.objects.calendar.values()].map(r=>r.body);
  assert.equal(bodies.filter(b=>b.includes('SUMMARY:✅ Lesson\r\n')).length,2);
  const open=bodies.find(b=>b.includes('SUMMARY:Lesson\r\n'));
  assert.match(open,/20261119T122500/);assert.match(open,/20261119T125500/);
  assert.ok(note.text.split('\n')[1].includes(marker));
  await p.sync(true);assert.equal(p.result.changed,0);p.onunload();
 });
 console.log(n+' plugin integration scenario groups passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
