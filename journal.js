"use strict";

class Journal {
 constructor(app, namespace) {
  this.app = app;
  this.key = 'abyss-notifications:journal:' + namespace;
  this.listeners = new Set();
  const saved = app.loadLocalStorage?.(this.key);
  this.records = Array.isArray(saved) ? saved.slice(-30) : [];
 }

 add(record) {
  const previous = this.records.at(-1);
  const coalesce = record.mode === 'автоматически' && previous?.mode === record.mode &&
   previous.status === record.status && previous.summary === record.summary &&
   ['Без изменений', 'Обмен отложен', 'Обмен пропущен'].includes(record.status) &&
   !previous.details.length && !record.details.length;
  // Keep the journal compact even when a whole calendar is rebuilt.
  this.records = [...(coalesce ? this.records.slice(0, -1) : this.records.slice(-29)), {
   at: new Date().toISOString(),
   ...record,
   repeats: coalesce ? (previous.repeats || 1) + 1 : 1,
   details: record.details.slice(0, 40).map(detail => detail.slice(0, 600)),
   omitted: Math.max(0, record.details.length - 40)
  }];
  try { this.app.saveLocalStorage?.(this.key, this.records); }
  catch { /* The current session can still show the journal. */ }
  for (const listener of this.listeners) listener();
 }
}

function renderJournal(host, records) {
 host.empty();
 if (!records.length) {
  host.createEl('p', {text:'Здесь появятся результаты обмена на этом устройстве.'});
  return;
 }
 for (const record of records.slice().reverse()) {
  const group = host.createEl('details', {cls:'an-journal-entry'});
  const time = new Date(record.at).toLocaleString('ru-RU');
  const repeats = record.repeats > 1 ? ' · ×' + record.repeats : '';
  group.createEl('summary', {text:time + ' · ' + record.status + ' · ' + record.mode + repeats});
  group.createEl('p', {text:record.summary});
  if (record.metrics) group.createEl('p', {text:record.metrics, cls:'an-journal-meta'});
  if (record.details.length) {
   const list = group.createEl('ul');
   for (const detail of record.details) list.createEl('li', {text:detail});
  }
  if (record.omitted) group.createEl('p', {text:'Ещё записей: ' + record.omitted});
 }
}

module.exports = {Journal, renderJournal};
