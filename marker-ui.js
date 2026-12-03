"use strict";
const markerPattern=()=>/<!-- (?:gcal|dav):[a-f0-9]{32} -->/g;
const spacedMarkerPattern=new RegExp('[ \\t]*'+markerPattern().source+'(?=[ \\t]|$)','g');
const selector='.abyss-calendar-item, .abyss-calendar-title, .abyss-calendar-preview-title, .abyss-right-title-view';
const titleEditorSelector='textarea.abyss-right-title-edit';
const wrapperClass='abyss-notifications-hidden-marker';
const wrapperSelector='span.'+wrapperClass;
function wrapMarkerText(node){
  const text=node.nodeValue,pattern=markerPattern();let match,last=0,changed=false;
  const doc=node.ownerDocument,fragment=doc.createDocumentFragment();
  while((match=pattern.exec(text))){
    changed=true;
    if(match.index>last)fragment.appendChild(doc.createTextNode(text.slice(last,match.index)));
    const span=doc.createElement('span');span.className=wrapperClass;
    span.hidden=true;span.setAttribute('aria-hidden','true');span.style.display='none';
    span.textContent=match[0];fragment.appendChild(span);last=match.index+match[0].length;
  }
  if(!changed)return false;
  if(last<text.length)fragment.appendChild(doc.createTextNode(text.slice(last)));
  node.replaceWith(fragment);return true;
}
function hideTitleEditor(field){
  if(Object.hasOwn(field,'value'))return;
  const view=field.ownerDocument.defaultView;
  if(!view)return;
  const native=Object.getOwnPropertyDescriptor(view.HTMLTextAreaElement.prototype,'value');
  if(!native?.get||!native.set)return;
  let original='',visible='',markers=[];

  function read(){
    const value=native.get.call(field);
    if(!markers.length)return value;
    if(value===visible)return original;
    const block=value.match(/\s+\^[\w-]+\s*$/);
    const title=(block?value.slice(0,block.index):value).trimEnd();
    return [title,...markers].filter(Boolean).join(' ')+(block?.[0]||'');
  }
  function write(value){
    const raw=String(value??'');
    const supplied=raw.match(markerPattern());
    if(supplied){
      original=raw;
      markers=supplied;
      visible=raw.replace(spacedMarkerPattern,'').replace(markerPattern(),'').trimEnd();
      native.set.call(field,visible);
    }else{
      native.set.call(field,value);
    }
  }

  // Keep the native editing surface clean while Abyss saves and restores complete titles.
  Object.defineProperty(field,'value',{configurable:true,get:read,set:write});
  const start=field.selectionStart,end=field.selectionEnd,direction=field.selectionDirection;
  write(native.get.call(field));
  field.setSelectionRange(start,end,direction);
  return ()=>{
    const installed=Object.getOwnPropertyDescriptor(field,'value');
    if(installed?.get!==read)return;
    const raw=read();
    delete field.value;
    native.set.call(field,raw);
  };
}
function installAbyssMarkerHider(owner,doc){
  if(!doc?.body||typeof MutationObserver==='undefined')return ()=>{};
  let stopped=false;
  const editors=new Map();
  function restore(){
    for(const release of editors.values())release();
    editors.clear();
    for(const span of doc.querySelectorAll(wrapperSelector))span.replaceWith(doc.createTextNode(span.textContent));
  }
  function clean(root){
    if(stopped||!owner.settings.hideMarkers)return;
    // Text-node hiding is only for Abyss's rendered labels.
    const walker=doc.createTreeWalker(root,4),nodes=[];let node;
    while((node=walker.nextNode())){
      const parent=node.parentElement;
      if(parent&&!parent.closest(wrapperSelector)&&!parent.closest('input,textarea,[contenteditable="true"],.cm-editor')&&markerPattern().test(node.nodeValue))nodes.push(node);
    }
    for(const text of nodes)wrapMarkerText(text);
  }
  function prepareEditor(field){
    if(editors.has(field))return;
    const release=hideTitleEditor(field);
    if(release)editors.set(field,release);
  }
  function scan(node){
    if(!owner.settings.hideMarkers)return;
    const element=node.nodeType===1?node:node.parentElement;
    if(!element)return;
    if(element.matches(titleEditorSelector))prepareEditor(element);
    else for(const field of element.querySelectorAll(titleEditorSelector))prepareEditor(field);
    const parent=element.closest(selector);
    if(parent)clean(parent);
    else for(const root of element.querySelectorAll(selector))clean(root);
  }
  const observer=new MutationObserver(records=>{
    for(const record of records){
      if(record.type==='characterData')scan(record.target);
      else for(const node of record.addedNodes)scan(node);
    }
    for(const [field,release] of editors){
      if(field.isConnected&&field.ownerDocument===doc)continue;
      release();
      editors.delete(field);
    }
  });
  observer.observe(doc.body,{subtree:true,childList:true,characterData:true});
  scan(doc.body);
  const refresh=()=>{if(owner.settings.hideMarkers)scan(doc.body);else restore();};
  owner.refreshAbyssMarkers=refresh;
  return ()=>{stopped=true;observer.disconnect();restore();if(owner.refreshAbyssMarkers===refresh)delete owner.refreshAbyssMarkers;};
}
module.exports={installAbyssMarkerHider,wrapMarkerText};
