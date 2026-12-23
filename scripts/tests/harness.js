// Fake Apps Script environment so scripts/extract-events.gs can be tested in
// node, with no Google account, no network and no Claude calls.
//
//   const { makeEnv } = require('./harness');
//   const env = makeEnv({ events: [[...row], ...], raw: [[...row], ...], now: '2026-12-22T15:00:00Z' });
//   env.sandbox.someFunction_(...)   // every function and constant in the script
//
// `events` / `raw` are data rows WITHOUT the header row; `eventsCsv` / `rawCsv`
// (paths to CSV exports that include the header) work too.
const fs = require('fs'), vm = require('vm'), path = require('path');
const Papa = require('papaparse');

function a1ToRC(a1) { const m = a1.match(/^([A-Z]+)(\d+)$/); let c = 0; for (const ch of m[1]) c = c * 26 + (ch.charCodeAt(0) - 64); return [Number(m[2]), c]; }

class Range {
  constructor(sheet, r, c, nr, nc) { Object.assign(this, { sheet, r, c, nr, nc }); }
  _get() { const out = []; for (let i = 0; i < this.nr; i++) { const row = []; for (let j = 0; j < this.nc; j++) row.push((this.sheet.data[this.r - 1 + i] || [])[this.c - 1 + j] ?? ''); out.push(row); } return out; }
  getValues() { return this._get(); }
  getDisplayValues() { return this._get().map(r => r.map(v => String(v))); }
  setValues(vals) {
    if (vals.length !== this.nr || vals.some(r => r.length !== this.nc)) throw new Error(`setValues size mismatch: got ${vals.length}x${vals[0] && vals[0].length}, range ${this.nr}x${this.nc}`);
    this.sheet.calls.setValues++;
    for (let i = 0; i < this.nr; i++) { while (this.sheet.data.length < this.r + i) this.sheet.data.push([]); const row = this.sheet.data[this.r - 1 + i]; for (let j = 0; j < this.nc; j++) { while (row.length < this.c + j) row.push(''); row[this.c - 1 + j] = vals[i][j]; } }
    return this;
  }
  setValue(v) { this.sheet.calls.setValue++; return this.setValuesRaw(v); }
  setValuesRaw(v) { for (let i = 0; i < this.nr; i++) { while (this.sheet.data.length < this.r + i) this.sheet.data.push([]); const row = this.sheet.data[this.r - 1 + i]; for (let j = 0; j < this.nc; j++) { while (row.length < this.c + j) row.push(''); row[this.c - 1 + j] = v; } } return this; }
  setNumberFormat() { return this; } setFontWeight() { return this; } setBackground() { return this; }
  clearContent() { for (let i = 0; i < this.nr; i++) { const row = this.sheet.data[this.r - 1 + i]; if (row) for (let j = 0; j < this.nc; j++) if (row.length >= this.c + j) row[this.c - 1 + j] = ''; } return this; }
}
class Sheet {
  constructor(name, data) { this.name = name; this.data = data; this.calls = { setValue: 0, setValues: 0, appendRow: 0 }; }
  getName() { return this.name; } setName(n) { this.name = n; return this; }
  getLastRow() { let n = this.data.length; while (n > 0 && this.data[n - 1].every(v => v === '' || v == null)) n--; return n; }
  getLastColumn() { return Math.max(0, ...this.data.slice(0, 50).map(r => r.length)); }
  getDataRange() { return new Range(this, 1, 1, Math.max(this.getLastRow(), 1), Math.max(this.getLastColumn(), 1)); }
  getRange(r, c, nr = 1, nc = 1) { return new Range(this, r, c, nr, nc); }
  getRangeList(list) { const sheet = this; return { setValue(v) { sheet.calls.setValue++; list.forEach(a => { const [r, c] = a1ToRC(a); new Range(sheet, r, c, 1, 1).setValuesRaw(v); }); } }; }
  appendRow(row) { this.calls.appendRow++; this.data.length = this.getLastRow(); this.data.push(row.map(v => v)); }
  deleteRows(start, n) { this.data.splice(start - 1, n); }
  deleteRow(r) { this.data.splice(r - 1, 1); }
  copyTo(ss) { const s = new Sheet('Copy of ' + this.name, this.data.map(r => r.slice())); ss.sheets.push(s); return s; }
}
class Spreadsheet {
  constructor() { this.sheets = []; }
  getSheetByName(n) { return this.sheets.find(s => s.name === n) || null; }
  getSheets() { return this.sheets; }
  insertSheet(n) { const s = new Sheet(n, []); this.sheets.push(s); return s; }
}

function loadCsv(file) { return Papa.parse(fs.readFileSync(file, 'utf8'), { skipEmptyLines: true }).data; }

const APPROVED_HEADERS = ['Event name', 'Venue', 'Town', 'Category', 'Start date', 'Start time', 'End time', 'Recurring?',
  'Recurrence rule', 'Description', 'Source link', 'Last verified', 'Tags', 'Cost', 'Age friendly?', 'Outdoor?', 'Image URL',
  'Submitted by', 'Location'];
const RAW_HEADERS = ['Timestamp', 'Url', 'Notes', 'Upload Image instead?', 'Submitted by', 'Processed', 'Location', 'Rescan', 'Town'];

// One Approved Events row from named fields: eventRow({ name: 'Trivia', venue: 'The Pub', rule: 'Every Tuesday' })
function eventRow(f) {
  return [f.name || '', f.venue || '', f.town || '', f.category || 'Other', f.date || '', f.start || '', f.end || '',
    f.date ? (f.recurring ? 'Yes' : 'No') : 'Yes', f.rule || '', f.description || '', f.src || '',
    f.verified || '', '', f.cost || '', '', '', '', f.by || '', f.area || 'Bristol'];
}
// One Form Responses row: sourceRow({ url: 'https://…', processed: 'done — 2 events added 2026-12-20', rescan: 'yes' })
function sourceRow(f) {
  return ['', f.url || '', f.notes || '', '', f.by || '', f.processed || '', f.area || '', f.rescan || '', f.town || ''];
}

function makeEnv({ events, raw, eventsCsv, rawCsv, now, fetch }) {
  const ss = new Spreadsheet();
  ss.sheets.push(new Sheet('Form Responses 1', rawCsv ? loadCsv(rawCsv) : [RAW_HEADERS.slice()].concat(raw || [])));
  ss.sheets.push(new Sheet('Approved Events', eventsCsv ? loadCsv(eventsCsv) : [APPROVED_HEADERS.slice()].concat(events || [])));
  const props = {}; const triggers = []; const logs = []; const sent = [];
  const clock = { now: new Date(now).getTime() };
  class FakeDate extends Date { constructor(...a) { if (a.length === 0) super(clock.now); else super(...a); } static now() { return clock.now; } }
  const sandbox = {
    console, Set, Map, JSON, Math, RegExp, Object, Array, String, Number, parseInt, parseFloat, isNaN, Date: FakeDate,
    Logger: { log: m => logs.push(String(m)) },
    Utilities: {
      formatDate(d, tz, fmt) {
        const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, weekday: 'long' }).formatToParts(d).map(p => [p.type, p.value]));
        const mon = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short' }).format(d);
        return fmt.replace('yyyy', parts.year).replace('MMM', mon).replace('MM', parts.month).replace('dd', parts.day).replace('HH', parts.hour === '24' ? '00' : parts.hour).replace('mm', parts.minute).replace('ss', parts.second).replace('EEEE', parts.weekday).replace(/\bd\b/, String(Number(parts.day)));
      },
      sleep(ms) { clock.now += ms; },
    },
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, flush() {} },
    LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock() {}, releaseLock() {} }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; } }) },
    ScriptApp: {
      getProjectTriggers: () => triggers.map(t => ({ getHandlerFunction: () => t.fn, _t: t })),
      deleteTrigger(t) { const i = triggers.indexOf(t._t); if (i >= 0) triggers.splice(i, 1); },
      newTrigger(fn) { const t = { fn }; const b = { timeBased: () => b, after: ms => { t.after = ms; return b; }, create: () => { triggers.push(t); return t; }, forSpreadsheet: () => b, onFormSubmit: () => b, onWeekDay: () => b, atHour: () => b, inTimezone: () => b }; return b; },
      WeekDay: { SUNDAY: 0, WEDNESDAY: 3 },
      getService: () => ({ getUrl: () => 'https://script.example/exec' }),
    },
    CacheService: { getScriptCache: () => ({ get: () => null, put() {} }) },
    // No network: every request is recorded in `sent`; `fetch` (optional) supplies the reply.
    UrlFetchApp: { fetch(url, opts) {
      sent.push({ url, opts });
      const r = fetch ? fetch(url, opts) : null;
      if (!r) throw new Error('network disabled in tests: ' + url);
      return { getResponseCode: () => r.code || 200, getContentText: () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) };
    } },
    DriveApp: {}, ContentService: {}, Session: { getActiveUser: () => ({ getEmail: () => 'owner@example.com' }), getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
  };
  vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(__dirname, '..', 'extract-events.gs'), 'utf8');
  // expose top-level const/let as globals so tests can reach and stub them
  vm.runInContext(src.replace(/^(const|let) /gm, 'var '), sandbox, { filename: 'extract-events.gs' });
  return { ss, sandbox, logs, triggers, props, clock, sent };
}
function toCsv(sheet) { return Papa.unparse(sheet.data.slice(0, sheet.getLastRow())); }
module.exports = { makeEnv, toCsv, loadCsv, eventRow, sourceRow, APPROVED_HEADERS, RAW_HEADERS };
