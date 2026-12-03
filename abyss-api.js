"use strict";
const {setSchedule, cleanTitle} = require('./model');

const observationFields = ['providerEpoch', 'revision', 'generation', 'scopeRevision', 'semanticsRevision'];
const retryable = new Set(['INCOMPLETE_READ', 'STALE_CURSOR', 'STALE_TARGET', 'STALE_REVISION']);

function deferred(message) {
 const error = Error(message);
 error.deferred = true;
 return error;
}

function value(result, action) {
 if (result?.ok) return result.value;
 const code = result?.error?.code || 'UNKNOWN';
 const message = 'Abyss Tasks: ' + action + ' (' + code + ').';
 throw retryable.has(code) ? deferred(message) : Error(message);
}

function openTaskIndex(app) {
 const currentProvider = () => app.plugins?.plugins?.['abyss-tasks'];
 const provider = currentProvider();
 if (typeof provider?.getApi !== 'function') {
  throw Error('Включи Abyss Tasks версии 2.4.0 или новее.');
 }
 const client = value(provider.getApi(1, {consumerId:'abyss-notifications'}), 'подключение к API');
 let latest, observed, unsubscribe;
 try {
  unsubscribe = value(client.subscribe(event => { latest = event; }), 'подписка на индекс');
 } catch (error) {
  client.dispose();
  throw error;
 }
 function assertCurrent() {
  if (currentProvider() !== provider || latest?.lifecycle !== 'ready' ||
      !observed || observationFields.some(field => latest[field] !== observed[field])) {
   throw deferred('Индекс Abyss Tasks изменился. Обмен продолжится после его обновления.');
  }
 }
 return {
  version: client.info.pluginVersion,
  assertCurrent,
  async list() {
   observed = value(await client.ready(), 'подготовка индекса');
   assertCurrent();
   const items = [], cursors = new Set();
   const limit = Math.min(500, client.info.limits.maxPageSize);
   let cursor;
   do {
    const page = value(await client.tasks.list({limit, ...(cursor ? {cursor} : {})}), 'чтение задач');
    assertCurrent();
    if (observationFields.some(field => page[field] !== observed[field])) {
     throw deferred('Страницы индекса Abyss Tasks получены из разных версий.');
    }
    items.push(...page.items);
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw Error('Abyss Tasks вернул повторяющуюся страницу индекса.');
    if (cursor) cursors.add(cursor);
   } while (cursor);
   return items;
  },
  dispose() {
   unsubscribe();
   client.dispose();
  }
 };
}

function mergeSnapshot(legacy, indexed) {
 const byLocation = new Map(indexed.map(task => [task.source.path + ':' + task.source.line, task]));
 const byTarget = new Map(indexed.map(task => [task.target, task]));
 const eligible = new Map();
 // Sort parents first so tag inheritance follows the API tree.
 indexed.sort((a, b) => a.source.path.localeCompare(b.source.path) || a.source.line - b.source.line);
 for (const task of indexed) {
  const tags = task.tags.map(tag => tag.startsWith('#') ? tag : '#' + tag);
  const parent = byTarget.get(task.parentTarget);
  eligible.set(task.target, !tags.includes('#task/default') &&
   (tags.length > 0 || (parent?.source.path === task.source.path && eligible.get(parent.target))));
 }
 const tasks = [];
 for (const row of legacy) {
  const task = byLocation.get(row.path + ':' + row.line);
  if (!task) {
   if (row.id || row.selected) tasks.push({...row, error:'Задача отсутствует в индексе Abyss Tasks. Проверь область индексации.'});
   continue;
  }
  if (task.statusSymbol !== undefined && task.statusSymbol !== row.statusSymbol) {
   throw deferred('Индекс Abyss Tasks ещё не отразил изменения в заметке.');
  }
  // Source text retains DAV IDs, legacy inline fields and the description as previously exported.
  const {dates} = task;
  const dueDate = dates.due ?? row.dueDate;
  const startDate = dates.start ?? row.startDate;
  const date = dueDate || dates.scheduled || row.scheduledDate || startDate;
  const time = task.time ?? row.time;
  const duration = task.durationMinutes ?? row.duration;
  const title = cleanTitle(task.title) || row.title;
  const merged = {...row, dueDate, startDate, date, time, duration, title,
   eligible: !!eligible.get(task.target), done: task.status === 'done' || task.status === 'cancelled',
   completed: dates.completion ?? row.completed, created: dates.created ?? row.created};
  merged.selected = merged.eligible && !!date;
  setSchedule(merged, task.recurrence ?? row.repeatText);
  tasks.push(merged);
 }
 return tasks;
}

module.exports = {openTaskIndex, mergeSnapshot, deferred};
