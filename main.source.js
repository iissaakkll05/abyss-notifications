"use strict";
const {Plugin,PluginSettingTab,Setting,Notice,Modal,Platform,requestUrl}=require('obsidian');
const {ViewPlugin,Decoration,EditorView}=require('@codemirror/view');
const {parseFile}=require('./model');
const {Transport}=require('./transport');
const {publish}=require('./engine');
const {recurrenceRepairs}=require('./identity');
const {createDavRequest}=require('./mobile-network');
const {installAbyssMarkerHider}=require('./marker-ui');
const {openTaskIndex, mergeSnapshot, deferred}=require('./abyss-api');
const {Journal, renderJournal}=require('./journal');
const uid=()=>{const b=new Uint8Array(16);crypto.getRandomValues(b);return [...b].map(x=>x.toString(16).padStart(2,'0')).join('');};
const defaults={enabled:true,devices:'desktop',server:'https://dav.fruux.com/',user:'',password:'',timezone:'Europe/Moscow',leadMinutes:0,delaySeconds:5,pollSeconds:300,exclude:'files/\nhome/\ntemplates/\nperiodic/statuses/\nperiodic/tasks.md',namespace:''};
const syncDevice=value=>value==='mobile'?'mobile':'desktop';
class TextModal extends Modal{constructor(app,title,body){super(app);this.title=title;this.body=body;}onOpen(){this.contentEl.createEl('h2',{text:this.title});this.contentEl.createEl('pre',{text:this.body,cls:'an-report'});}}
class JournalModal extends Modal {
 constructor(plugin) { super(plugin.app); this.plugin = plugin; }
 onOpen() {
  this.contentEl.createEl('h2', {text:'Журнал Abyss Notifications'});
  const report = this.contentEl.createEl('div', {cls:'an-journal'});
  const journal = this.plugin.journal;
  this.render = () => renderJournal(report, journal.records);
  journal.listeners.add(this.render);
  this.render();
 }
 onClose() { this.plugin.journal.listeners.delete(this.render); }
}
function groupIssues(issues) {
 const rows = new Map();
 for (const issue of issues) {
  const key = JSON.stringify([issue.path, issue.line]);
  if (!rows.has(key)) rows.set(key, {...issue, messages:new Set()});
  rows.get(key).messages.add(issue.message);
 }
 return [...rows.values()].map(row => ({...row, message:[...row.messages].join(' · ')}));
}
function hideMarkers(owner){return ViewPlugin.fromClass(class{
 constructor(view){this.update({view});}update({view}){const ranges=[];if(owner.settings.hideMarkers)for(const v of view.visibleRanges){const start=view.state.doc.lineAt(v.from).from,end=view.state.doc.lineAt(v.to).to,text=view.state.doc.sliceString(start,end);for(const m of text.matchAll(/<!-- (?:dav|gcal):[a-f0-9]{32} -->/g))ranges.push(Decoration.replace({}).range(start+m.index,start+m.index+m[0].length));}this.decorations=Decoration.set([...new Map(ranges.map(r=>[r.from,r])).values()].sort((a,b)=>a.from-b.from));}
 },{decorations:v=>v.decorations,provide:p=>EditorView.atomicRanges.of(v=>v.plugin(p)?.decorations||Decoration.none)});}
module.exports=class Notifications extends Plugin{
 async onload(){
  const stored=await this.loadData();this.saved=JSON.stringify(stored);this.settings={...defaults,...stored,hideMarkers:true};if(!/^[a-f0-9]{32}$/.test(this.settings.namespace))this.settings.namespace=uid();
  if(!stored){try{const path=(this.app.vault.configDir||'.obsidian')+'/plugins/task-calendar-bridge/data.json';if(await this.app.vault.adapter.exists(path)){const old=JSON.parse(await this.app.vault.adapter.read(path));this.settings.server=old.davServer||defaults.server;this.settings.user=old.davUser||'';this.settings.password=old.davPassword||'';this.settings.timezone=old.timezone||defaults.timezone;}}catch{/* Connection can be configured manually. */}}
  this.settings.devices = syncDevice(this.settings.devices);
  this.cache=new Map();this.writing=new Set();this.revision=0;this.stopped=false;this.running=false;this.lastEdit=0;this.errors=[];
  this.journal = new Journal(this.app, this.settings.namespace);
  this.checkpointKey = 'abyss-notifications:checkpoint:' + this.settings.namespace;
  this.checkpoint = this.app.loadLocalStorage?.(this.checkpointKey) || {
   account:stored?.account, state:stored?.state || {}, home:stored?.home, homeAccount:stored?.homeAccount
  };
  this.savedCheckpoint = JSON.stringify(this.checkpoint);
  this.retryKey = 'abyss-notifications:retry:' + this.settings.namespace;
  const savedRetry = this.app.loadLocalStorage?.(this.retryKey);
  this.failures = Math.max(0, Math.min(4, Math.trunc(savedRetry?.failures) || 0));
  this.retryAt = Math.min(Number(savedRetry?.retryAt) || 0, Date.now() + 30 * 60000);
  if (this.retryAt > Date.now()) this.phase = this.retryMessage();
  this.native=createDavRequest(requestUrl,{ios:!!Platform.isIosApp});this.addSettingTab(new Settings(this.app,this));
  this.addCommand({id:'sync',name:'Синхронизировать сейчас',callback:()=>this.sync(true)});
  this.addCommand({id:'status',name:'Состояние и пропущенные задачи',callback:()=>this.showStatus()});
  this.addCommand({id:'log',name:'Открыть журнал',callback:()=>this.showLog()});
  this.registerEditorExtension(hideMarkers(this));this.stopHider=installAbyssMarkerHider(this,document);
  for(const name of ['create','modify','delete','rename'])this.registerEvent(this.app.vault.on(name,(f)=>{if(f.extension==='md'&&!this.writing.has(f.path)){this.cache.delete(f.path);this.revision++;this.lastEdit=Date.now();this.schedule();}}));
  this.registerDomEvent(document,'visibilitychange',()=>{clearTimeout(this.timer);if(!document.hidden)this.schedule();});
  if (!stored?.namespace && this.onSyncDevice()) await this.save();
  this.restartPolling();this.app.workspace.onLayoutReady(()=>this.schedule());
 }
 onunload(){this.stopped=true;clearTimeout(this.timer);clearInterval(this.pollTimer);this.stopHider?.();}
 onSyncDevice(){return this.settings.devices===(Platform.isMobileApp||Platform.isIosApp||Platform.isAndroidApp?'mobile':'desktop');}
 allowed(){return this.settings.enabled&&this.onSyncDevice();}
 restartPolling(){clearInterval(this.pollTimer);clearTimeout(this.timer);if(this.allowed()&&!this.stopped)this.registerInterval(this.pollTimer=setInterval(()=>this.schedule(0),Math.max(60,this.settings.pollSeconds)*1000));}
 schedule(delay=500){if(this.stopped||!this.allowed()||document.hidden)return;clearTimeout(this.timer);this.timer=setTimeout(()=>this.sync(),Math.max(delay,this.lastEdit+this.settings.delaySeconds*1000-Date.now(),this.retryAt-Date.now()));}
 retryMessage() {
  return 'Следующая автоматическая попытка после ' + new Date(this.retryAt).toLocaleTimeString() + '. Ручной запуск доступен сейчас.';
 }
 setRetry(failed) {
  this.failures = failed ? Math.min(this.failures + 1, 4) : 0;
  const minutes = [0, 5, 10, 20, 30][this.failures];
  this.retryAt = failed ? Date.now() + minutes * 60000 : 0;
  this.app.saveLocalStorage?.(this.retryKey, {failures:this.failures, retryAt:this.retryAt});
  if (failed) this.schedule();
 }
 eligible(path){return !path.split('/').some(p=>p.startsWith('.'))&&!path.includes('.sync-conflict-')&&!this.settings.exclude.split('\n').map(x=>x.trim()).filter(Boolean).some(x=>x.endsWith('/')?path.startsWith(x):path===x);}
 async save(){this.revision++;const data=JSON.stringify(this.settings);this.saveQueue=(this.saveQueue||Promise.resolve()).catch(()=>{}).then(async()=>{if(data!==this.saved){await this.saveData(JSON.parse(data));this.saved=data;}});await this.saveQueue;}
 async onExternalSettingsChange(){
  const data=await this.loadData();
  if(!data||JSON.stringify(data)===this.saved)return;
  if(this.running){this.revision++;this.externalPending=true;return;}
  Object.assign(this.settings,data,{devices:syncDevice(data.devices)});
  this.saved=JSON.stringify(data);this.cache.clear();this.restartPolling();this.schedule();
 }
 saveCheckpoint(){
  const snapshot=JSON.stringify(this.checkpoint);
  if(snapshot===this.savedCheckpoint)return;
  try{
   this.app.saveLocalStorage?.(this.checkpointKey,JSON.parse(snapshot));
   this.savedCheckpoint=snapshot;
   this.checkpointWarning='';
  }catch{
   this.checkpointWarning='Локальное состояние обмена не сохранилось. При следующем запуске записи будут сверены с CalDAV.';
  }
 }
 showLog(){new JournalModal(this).open();}
 showStatus(){new TextModal(this.app,'Состояние Abyss Notifications',[this.phase||'Ожидание',this.lastSuccess?'Последний успешный обмен: '+this.lastSuccess:'',this.result?'Операции на сервере: записано '+this.result.writes+'; удалено '+this.result.deletes+'; задач в обмене: '+this.result.selected:'',this.result&&this.errors.length?'Пропущенные задачи сохранены на сервере без изменений; остальные синхронизированы.':'',...this.errors.map(e=>(e.title?'«'+e.title+'»\n':'')+e.path+':'+(e.line+1)+' — '+e.message)].filter(Boolean).join('\n')).open();}
 legacyActive(){return !!this.app.plugins?.enabledPlugins?.has('task-calendar-bridge');}
 async snapshot(){
  const tasks=[],seen=new Set();let reads=0,parses=0;
  for(const f of this.app.vault.getMarkdownFiles()){
   if(!this.eligible(f.path))continue;seen.add(f.path);const signature=f.stat.mtime+':'+f.stat.size;let entry=this.cache.get(f.path);
   if(!entry||entry.signature!==signature){const text=await this.app.vault.read(f);reads++;entry={signature,text,tasks:parseFile(text,f.path)};parses++;this.cache.set(f.path,entry);}tasks.push(...entry.tasks);
  }
  for(const path of this.cache.keys())if(!seen.has(path))this.cache.delete(path);
  return {tasks,reads,parses};
 }
 async assignIds(tasks,guard){
  const repairs=recurrenceRepairs(tasks,this.checkpoint.state);
  const changes=[...repairs,...tasks.filter(t=>t.selected&&!t.error&&!t.id).map(task=>({task}))];
  const byPath=new Map();
  for(const change of changes){
   if(!byPath.has(change.task.path))byPath.set(change.task.path,[]);
   byPath.get(change.task.path).push({...change,id:uid()});
  }
  for(const [path,rows] of byPath){
   await guard();
   const file=this.app.vault.getAbstractFileByPath(path),entry=this.cache.get(path);
   if(!file)throw deferred('Заметка была перемещена во время обмена.');
   const parts=entry.text.split(/(\r?\n)/);
   for(const {task,oldId,id} of rows){
    const index=task.line*2, marker='<!-- dav:'+id+' -->';
    const line=parts[index];
    if(line!==task.rawLine)throw deferred('Строка задачи изменилась во время обмена.');
    const block=line.match(/\s+\^[\w-]+\s*$/);
    parts[index]=oldId ? line.replace(new RegExp('<!-- (?:dav|gcal):'+oldId+' -->'),marker)
     : block ? line.slice(0,block.index)+' '+marker+block[0] : line+' '+marker;
   }
   const desired=parts.join('');
   this.writing.add(path);
   try{
    await this.app.vault.process(file,current=>{
     if(current!==entry.text)throw deferred('Заметка изменилась во время обмена.');
     return desired;
    });
    const actual=await this.app.vault.read(file);
    if(actual!==desired)throw deferred('Заметка изменилась сразу после записи метки.');
    this.cache.set(path,{signature:file.stat.mtime+':'+file.stat.size,text:desired,tasks:parseFile(desired,path)});
   }finally{this.writing.delete(path);}
  }
  return changes.length;
 }
 async sync(manual=false){
  if(this.stopped||document.hidden)return;
  if(!this.onSyncDevice()){
   if(manual)new Notice('Синхронизация назначена на '+(this.settings.devices==='mobile'?'телефон.':'компьютер.'));
   return;
  }
  if(!manual&&!this.allowed())return;
  if(!manual && this.retryAt > Date.now()){this.schedule();return;}
  if(this.running){if(manual)this.manualQueued=true;return;}
  const mode=manual?'вручную':'автоматически', details=[];
  const blocked=this.legacyActive()?'Сначала отключи старый Abyss Fruux Bridge.':
   !this.settings.user||!this.settings.password?'Укажи логин и пароль CalDAV в настройках Abyss Notifications.':'';
  if(blocked){
   this.phase=blocked;
   this.journal.add({status:'Обмен пропущен',mode,summary:blocked,details});
   if(manual)new Notice(blocked);
   return;
  }
  if(!manual && Date.now()-this.lastEdit<this.settings.delaySeconds*1000){this.phase='Ожидаю окончания ввода';this.schedule();return;}
  this.running=true;clearTimeout(this.timer);this.errors=[];this.result=null;
  const revision=this.revision,start=Date.now(),settings={...this.settings};
  let requests=0,index,reads=0,parses=0,status='Ошибка обмена',waiting=false;
  const checkLocal=async()=>{
   if(this.stopped||document.hidden||this.revision!==revision||!this.onSyncDevice()||!manual&&!this.allowed()){
    throw deferred('Заметка или настройки изменились либо Obsidian ушёл в фон.');
   }
  };
  const guard=async()=>{
   await checkLocal();
   index.assertCurrent();
  };
  this.phase='Читаю задачи через Abyss Tasks';
  try{
   index=openTaskIndex(this.app);
   const indexed=await index.list();
   const snapshot=await this.snapshot();
   reads=snapshot.reads;parses=snapshot.parses;
   await guard();
   let tasks=mergeSnapshot(snapshot.tasks,indexed);
   const account=JSON.stringify([settings.server,settings.user]);
   if(this.checkpoint.account!==account){
    this.checkpoint={account,state:{}};
    this.remoteResources=new Map();
   }
   const marked=await this.assignIds(tasks,checkLocal);
   if(marked){
    details.push('Добавлены или обновлены метки CalDAV в задачах: '+marked);
    // Saving a marker can invalidate the API observation even though the task fields did not change.
    const refreshed=await index.list();
    const current=await this.snapshot();
    reads+=current.reads;parses+=current.parses;
    await guard();
    tasks=mergeSnapshot(current.tasks,refreshed);
   }
   await guard();
   this.errors=tasks.filter(t=>(t.selected||t.id)&&t.error).map(t=>({path:t.path,line:t.line,title:t.title,message:t.error}));
   this.phase='Отправляю задачи в CalDAV';
   const transport=new Transport(async p=>{
    await guard();
    requests++;
    try{return await this.native(p);}
    catch(error){
     if(error?.code==='DAV_TIMEOUT'||error?.code==='DAV_IN_FLIGHT')throw error;
     throw Error('Нет ответа CalDAV. Проверь доступ к серверу из Obsidian.');
    }
   },{davServer:settings.server,davUser:settings.user,davPassword:settings.password,timezone:settings.timezone,davHomeHint:this.checkpoint.home||''});
   transport.resourceCache=this.remoteResources||(this.remoteResources=new Map());
   const counts={create:0,update:0,delete:0,confirmed:0};
   this.result=await publish({tasks,transport,settings,vault:this.app.vault.getName(),state:this.checkpoint.state,guard,
    save:()=>this.saveCheckpoint(),log:(op,kind,id,reason,task)=>{
     counts[op]++;
     const action={create:'Создано',update:'Обновлено',delete:'Удалено',confirmed:'Сверено'}[op];
     const label=task?.title ? '«'+task.title+'»' : task?.path || id.slice(0,8);
     details.push([action,kind==='calendar'?'событие':'напоминание',label,reason].filter(Boolean).join(' · '));
    }});
   this.checkpoint.home=transport.homeUrl;
   this.saveCheckpoint();
   this.errors=groupIssues([...this.errors,...this.result.issues]);
   status=this.errors.length?'Частичный обмен':this.result.changed?'Обмен завершён':'Без изменений';
   this.phase=(this.errors.length?'Частично: ':'Готово: ')+'создано '+counts.create+', обновлено '+counts.update+', удалено '+counts.delete+', сверено '+counts.confirmed+(this.errors.length?', пропущено '+this.errors.length:'')+'.';
   this.lastSuccess=new Date().toLocaleString();
   const recovered = this.failures > 0;
   if(recovered) this.setRetry(false);
   if(manual || recovered || this.result.changed) new Notice(this.phase,4500);
  }catch(error){
   waiting=!!error.deferred;
   if(waiting)status='Обмен отложен';
   else this.setRetry(true);
   const reason=/^(Abyss Tasks|Включи Abyss|Индекс Abyss|Страницы индекса|CalDAV|Нет ответа CalDAV|Заметка|Строка задачи)/.test(error.message)||error.code==='DAV_TIMEOUT'||error.code==='DAV_IN_FLIGHT'
    ? error.message : 'Не удалось прочитать данные или выполнить запрос. Проверь подключение и повтори обмен.';
   this.phase=reason+(waiting||!this.allowed()?'':' '+this.retryMessage());
   if(manual)new Notice(this.phase,6500);
  }finally{
   index?.dispose();
   this.running=false;
   const issues=this.errors.map(e=>'Пропущено · '+(e.title?'«'+e.title+'» · ':'')+e.path+':'+(e.line+1)+' · '+e.message);
   if(this.checkpointWarning)issues.unshift(this.checkpointWarning);
   this.journal.add({status,mode,summary:this.phase,details:[...issues,...details],
    metrics:[index?'Abyss Tasks '+index.version:'','заметок прочитано: '+reads+', разобрано: '+parses,'запросов CalDAV: '+requests,((Date.now()-start)/1000).toFixed(1)+' с'].filter(Boolean).join(' · ')});
   if(this.externalPending){this.externalPending=false;await this.onExternalSettingsChange();}
   if(this.manualQueued){this.manualQueued=false;await this.sync(true);}
   else if(waiting)this.schedule(10000);
   else if(this.revision!==revision)this.schedule();
  }
 }
};
class Settings extends PluginSettingTab{
 constructor(app,plugin){super(app,plugin);this.plugin=plugin;}
 display(){
  const p=this.plugin,s=p.settings,e=this.containerEl;e.empty();e.addClass('an-settings');e.createEl('h2',{text:'Abyss Notifications · '+p.manifest.version});e.createEl('p',{text:'Abyss Tasks → CalDAV → телефон. Дата без времени — напоминание без сигнала, время без длительности — напоминание с сигналом, время с длительностью — событие.'});
  e.createEl('p',{text:p.legacyActive()?'Для запуска отключи старый Abyss Fruux Bridge.':p.phase||(p.allowed()?'Автоматический обмен включён на этом устройстве.':p.onSyncDevice()?'Обмен запускается по команде.':'Обмен назначен на другое устройство.')});
  new Setting(e).setName('Обмен').addButton(b=>b.setButtonText('Синхронизировать').setDisabled(!p.onSyncDevice()).onClick(async()=>{await p.sync(true);this.display();}));
  new Setting(e).setName('Состояние и пропущенные задачи').addButton(b=>b.setButtonText('Открыть').onClick(()=>p.showStatus())).addButton(b=>b.setButtonText('Журнал').onClick(()=>p.showLog()));
  new Setting(e).setName('Устройство для обмена').setDesc('Автоматический и ручной запуск работают на выбранном устройстве.').addDropdown(d=>d.addOptions({mobile:'Телефон',desktop:'Компьютер'}).setValue(s.devices).onChange(async v=>{s.devices=v;await p.save();p.restartPolling();p.schedule();this.display();}));
  new Setting(e).setName('Автоматический обмен').addToggle(t=>t.setValue(s.enabled).onChange(async v=>{s.enabled=v;await p.save();p.restartPolling();p.schedule();}));
  const text=(key,label,secret=false)=>new Setting(e).setName(label).addText(t=>{t.setValue(String(s[key]));t.inputEl.type=secret?'password':'text';t.inputEl.autocomplete='off';t.inputEl.addEventListener('change',async()=>{s[key]=t.getValue().trim();await p.save();});});
  text('server','Сервер CalDAV');text('user','Логин CalDAV');text('password','Пароль CalDAV',true);text('timezone','Часовой пояс');
  new Setting(e).setName('Подключение').addButton(b=>b.setButtonText('Проверить').onClick(async()=>{try{if(p.running)throw Error('Дождись окончания обмена.');const transport=new Transport(p.native,{davServer:s.server,davUser:s.user,davPassword:s.password});await transport.discover('ALL');new Notice('Подключение работает. Данные на сервере не менялись.');}catch(err){new Notice(err.message,8000);}}));
  new Setting(e).setName('Уведомление').addDropdown(d=>d.addOptions({'0':'В указанное время','5':'За 5 минут','10':'За 10 минут','15':'За 15 минут','30':'За 30 минут'}).setValue(String(s.leadMinutes)).onChange(async v=>{s.leadMinutes=+v;await p.save();p.schedule();}));
  new Setting(e).setName('Пауза после ввода').addDropdown(d=>d.addOptions({'3':'3 секунды','5':'5 секунд','10':'10 секунд','15':'15 секунд'}).setValue(String(s.delaySeconds)).onChange(async v=>{s.delaySeconds=+v;await p.save();}));
  new Setting(e).setName('Проверять сервер').setDesc('Правки заметок отправляются после паузы ввода. Эта проверка восстанавливает изменения, сделанные в приложениях телефона.').addDropdown(d=>d.addOptions({'60':'Раз в минуту','300':'Раз в 5 минут','900':'Раз в 15 минут'}).setValue(String(s.pollSeconds)).onChange(async v=>{s.pollSeconds=+v;await p.save();p.restartPolling();}));
  new Setting(e).setName('Не читать эти пути').setDesc('Папки заканчивай знаком /. Один путь на строку.').addTextArea(t=>t.setValue(s.exclude).onChange(async v=>{s.exclude=v;await p.save();}));
  e.createEl('p',{text:'Коллекции: '+p.app.vault.getName()+' — Напоминания / '+p.app.vault.getName()+' — Календарь. Изменения на телефоне не импортируются. Завершённые задачи Obsidian тоже выгружаются. Данные подключения хранятся в настройках плагина в хранилище.'});
 }
}
