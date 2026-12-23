// Tests for scripts/extract-events.gs. Run with:  npm test
// Nothing here touches the real sheet, the network or Claude — see harness.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv, eventRow, sourceRow } = require('./harness');

const NOW = '2026-12-22T15:00:00Z'; // a Tuesday
const fresh = (opts = {}) => makeEnv({ now: NOW, ...opts });
const weekly = (name, extra = {}) => ({ name, venue: 'The Pub', isRecurring: true, recurrenceRule: 'Every Tuesday', ...extra });
const COL = { name: 0, venue: 1, category: 3, date: 4, start: 5, rule: 8, src: 10, verified: 11 };
const rowsOf = env => env.ss.getSheetByName('Approved Events').data.slice(1);
// Values made inside the script's sandbox → ordinary values, so deepEqual can compare them
const plain = v => JSON.parse(JSON.stringify(v));

test('opening hours are not events', () => {
  const g = fresh().sandbox;
  const drop = [
    { name: 'Dinner Service', category: 'Food/Drink', recurrenceRule: 'Daily 5–9 PM' },
    { name: 'Open Daily', category: 'Other', recurrenceRule: 'Daily' },
    { name: 'Winter Hours', category: 'Other', recurrenceRule: 'Wed–Sun' },
    { name: 'Tasting Room', category: 'Food/Drink', recurrenceRule: 'Daily' },
    { name: 'Tank Patio', category: 'Food/Drink', recurrenceRule: 'Friday – Sunday', description: 'Tank Patio open Friday through Sunday.' },
  ];
  const keep = [
    { name: 'Trivia Night', category: 'Trivia', recurrenceRule: 'Every Tuesday' },
    { name: 'Sunday Brunch & Live Music', category: 'Live Music', recurrenceRule: 'Every Sunday' },
    { name: 'Christmas Eve Dinner Service', category: 'Food/Drink', startDate: '2026-12-24' }, // dated one-off
    { name: 'Open Mic', category: 'Live Music', recurrenceRule: 'Every Monday', description: 'Doors open at 6.' },
  ];
  drop.forEach(e => assert.equal(g.isOpeningHours_({ isRecurring: true, ...e }), true, e.name));
  keep.forEach(e => assert.equal(g.isOpeningHours_({ isRecurring: true, ...e }), false, e.name));
});

test('named food and drink deals are filed under Happy Hour', () => {
  const g = fresh().sandbox;
  const out = g.dropNonEvents_([
    weekly('Taco Tuesday', { category: 'Food/Drink', description: '$3 tacos all night' }),
    weekly('Wing Night', { category: 'Food/Drink' }),
    weekly('Daily Specials', { category: 'Food/Drink', recurrenceRule: 'Daily' }),
    weekly('Kids Eat Free', { category: 'Food/Drink', recurrenceRule: 'Monday–Friday' }),
    weekly('Food Truck Tuesdays', { category: 'Food/Drink' }),
    weekly('Sunday Brunch', { category: 'Food/Drink', recurrenceRule: 'Every Sunday 10 AM–1 PM' }),
    weekly('Trivia Night', { category: 'Trivia', description: '$5 pints during trivia' }),
  ]);
  const cat = Object.fromEntries(out.map(e => [e.name, e.category]));
  assert.equal(cat['Taco Tuesday'], 'Happy Hour');
  assert.equal(cat['Wing Night'], 'Happy Hour');
  assert.equal(cat['Daily Specials'], 'Happy Hour');
  assert.equal(cat['Kids Eat Free'], 'Happy Hour');
  assert.equal(cat['Food Truck Tuesdays'], 'Food/Drink');
  assert.equal(cat['Sunday Brunch'], 'Food/Drink');
  assert.equal(cat['Trivia Night'], 'Trivia');
});

test('placeholders with no day or schedule are left out', () => {
  const g = fresh().sandbox;
  const vague = [
    'Recurring (frequency not specified)', 'Weekly (day not specified)', 'Specials being updated',
    'See venue for current happy hour schedule', 'Recurring (schedule available on Facebook)',
    'Throughout the year (schedule varies)', 'Weekly (specific days/times not specified)', 'Dates TBA',
  ];
  vague.forEach(rule => assert.equal(g.isPlaceholder_({ name: 'X', isRecurring: true, recurrenceRule: rule }), true, rule));
  const fine = [
    'Every Tuesday at 7 PM', 'Daily', 'Fridays (see website for the band)', 'Year-round', 'Ongoing', '',
    'Monthly', 'Nov 24, 2026 – Jan 1, 2027',
  ];
  fine.forEach(rule => assert.equal(g.isPlaceholder_({ name: 'X', isRecurring: true, recurrenceRule: rule }), false, rule));
  // a dated event is never a placeholder, whatever its rule says
  assert.equal(g.isPlaceholder_({ name: 'X', startDate: '2027-01-09', recurrenceRule: 'Time TBA' }), false);
  const kept = g.dropNonEvents_([weekly('Trivia Nights', { recurrenceRule: 'Recurring (frequency not specified)' }), weekly('Trivia')]);
  assert.deepEqual(plain(kept.map(e => e.name)), ['Trivia']);
});

test('dates the page never mentions are thrown out', () => {
  const g = fresh().sandbox;
  // The guard only judges pages that write their dates out (five or more)
  const page = 'Live music this winter! Saturday January 9 — The Fat City Band. Friday January 15 — Dan Lawson Band. ' +
    'January 16 — Vyntyge Skynyrd. January 22 — No Static. January 23 — Soul Rebel Project. January 29 — Friendly Fowl.';
  const out = g.dropMadeUpDates_([
    { name: 'The Fat City Band', startDate: '2027-01-09' },
    { name: 'Dan Lawson Band', startDate: '2027-01-15' },
    { name: 'Invented Show', startDate: '2027-02-20' },
    { name: 'Trivia', isRecurring: true, recurrenceRule: 'Every Tuesday' },
  ], page, '2026-12-22');
  assert.deepEqual(plain(out.map(e => e.name)), ['The Fat City Band', 'Dan Lawson Band', 'Trivia']);
});

test('a weekly event is stored once and confirmed on later scans', () => {
  const env = fresh({ events: [
    eventRow({ name: 'Trivia Night', venue: 'The Pub', category: 'Trivia', start: '19:00', rule: 'Every Tuesday at 7 PM', src: 'https://thepub.example/events', verified: '2026-11-20' }),
  ] });
  const g = env.sandbox, sheet = env.ss.getSheetByName('Approved Events');
  const res = g.writeEvents(sheet, g.normalizeRecurring([
    { name: 'TUESDAYS: Trivia Night', venue: 'The Pub', category: 'Trivia', startTime: '19:30', isRecurring: true, recurrenceRule: 'Every Tuesday at 7:30 PM' },
    { name: 'Open Mic', venue: 'The Pub', category: 'Live Music', startTime: '20:00', isRecurring: true, weekday: 'Thursday', recurrenceRule: '' },
    { name: 'New Year Bash', venue: 'The Pub', category: 'Other', startDate: '2026-12-31', isRecurring: false },
    { name: 'Last Week Show', venue: 'The Pub', category: 'Other', startDate: '2026-12-15', isRecurring: false },
  ]), 'https://thepub.example/events', 'tester', g.buildExistingIndex(sheet), 'Bristol', 'Bristol', '2027-03-22');
  assert.deepEqual({ added: res.added, confirmed: res.confirmed }, { added: 2, confirmed: 1 });
  const rows = rowsOf(env);
  assert.equal(rows.length, 3);
  // the stored row was confirmed in place and picked up the new time
  assert.deepEqual([rows[0][COL.name], rows[0][COL.start], rows[0][COL.rule], rows[0][COL.verified]],
    ['Trivia Night', '19:30', 'Every Tuesday at 7:30 PM', '2026-12-22']);
  const mic = rows.find(r => r[COL.name] === 'Open Mic');
  assert.deepEqual([mic[COL.date], mic[COL.rule]], ['', 'Every Thursday']);
  assert.ok(rows.some(r => r[COL.name] === 'New Year Bash' && r[COL.date] === '2026-12-31'));
});

test('a new row reuses the spelling already stored for its venue', () => {
  const env = fresh({ events: [
    eventRow({ name: 'Happy Hour', venue: 'Walt & Whitman Brewing', category: 'Happy Hour', src: 'https://www.waltandwhitman.example/events' }),
    eventRow({ name: 'Trivia', venue: 'Walt & Whitman Brewing', src: 'https://www.waltandwhitman.example/events' }),
    eventRow({ name: 'Raw Bar Happy Hour', venue: "Benjamin's Raw Bar", category: 'Happy Hour', src: 'https://benjamins.example' }),
    eventRow({ name: 'Polo', venue: 'Newport Polo', src: 'https://calendar.example/newport' }),
    eventRow({ name: 'Bingo', venue: 'The Fastnet Pub', src: 'https://calendar.example/newport' }),
  ] });
  const g = env.sandbox;
  const known = g.buildExistingIndex(env.ss.getSheetByName('Approved Events')).venues;
  const pick = (v, src) => g.pickVenueSpelling_(v, src, known);
  // same place, worded differently
  assert.equal(pick('Walt and Whitman Brewing Company', 'https://www.waltandwhitman.example/events'), 'Walt & Whitman Brewing');
  assert.equal(pick('Walt & Whitman Brewing Co.', 'https://somewhere-else.example'), 'Walt & Whitman Brewing');
  // the venue's own site calling itself something slightly different
  assert.equal(pick("Benjamin's Newport RI", 'https://benjamins.example/specials'), "Benjamin's Raw Bar");
  // a shared calendar lists many venues — they must stay separate
  assert.equal(pick('Newport Vineyards', 'https://calendar.example/newport'), 'Newport Vineyards');
  assert.equal(pick('The Landing', 'https://calendar.example/newport'), 'The Landing');
  // a different venue that merely starts the same way, from a different site
  assert.equal(pick("Benjamin's Bakery", 'https://bakery.example'), "Benjamin's Bakery");
  assert.equal(pick('Brand New Place', 'https://new.example'), 'Brand New Place');

  const sheet = env.ss.getSheetByName('Approved Events');
  g.writeEvents(sheet, [weekly('Mug Club', { venue: 'Walt and Whitman Brewing Company', recurrenceRule: 'Every Wednesday' })],
    'https://www.waltandwhitman.example/events', '', g.buildExistingIndex(sheet), 'Saratoga', 'Saratoga Springs', '2027-03-22');
  assert.equal(rowsOf(env).find(r => r[COL.name] === 'Mug Club')[COL.venue], 'Walt & Whitman Brewing');
});

test('Sunday housekeeping: finished, stale and duplicate rows go; spellings are unified', () => {
  const env = fresh();
  const g = env.sandbox;
  const header = env.ss.getSheetByName('Approved Events').data[0];
  const src = 'https://thepub.example/events';
  const res = g.tidyRows_(header, [
    eventRow({ name: 'Old Show', venue: 'The Pub', date: '2026-12-01', src }),
    eventRow({ name: 'Next Show', venue: 'The Pub', date: '2026-12-30', src }),
    eventRow({ name: 'Trivia', venue: 'The Pub', rule: 'Every Tuesday', src, verified: '2026-12-20' }),
    eventRow({ name: 'Trivia', venue: 'The Pub', rule: 'Every Tuesday', src, verified: '2026-11-01' }),      // duplicate
    eventRow({ name: 'Karaoke', venue: 'The Pub', rule: 'Every Friday', src, verified: '2026-06-01' }),      // not confirmed in 150+ days
    eventRow({ name: 'Happy Hour', venue: 'The Pub', category: 'Happy Hour', rule: 'Mon–Fri 4–6', src, verified: '2026-06-01' }), // stale deal
    eventRow({ name: 'Happy Hour', venue: 'Pub Two', category: 'Happy Hour', rule: 'Mon–Fri 4–6', src: 'https://pubtwo.example', verified: '2026-12-01' }),
    eventRow({ name: 'Bingo', venue: 'Pub Two Co.', rule: 'Every Monday', src: 'https://pubtwo.example', verified: '2026-12-01' }),
  ], '2026-12-22', { collapse: false });
  const names = plain(res.rows.map(r => r[COL.venue] + ' / ' + r[COL.name])).sort();
  assert.deepEqual(names, ['Pub Two / Bingo', 'Pub Two / Happy Hour', 'The Pub / Next Show', 'The Pub / Trivia']);
  assert.equal(res.stats.over, 1);
  assert.equal(res.stats.stale, 2);
  assert.equal(res.stats.duplicates, 1);
  assert.equal(res.stats.venueFixed, 1);
});

test('how often a source is re-read', () => {
  const g = fresh().sandbox;
  assert.equal(g.nextRescanPolicy('', '', false, 3, 3), 'no');                       // photo or typed notes
  assert.equal(g.nextRescanPolicy('', 'https://a.example', false, 4, 2), 'yes');     // has dated events
  assert.equal(g.nextRescanPolicy('yes', 'https://a.example', true, 3, 0), 'monthly'); // weekly events only
  assert.equal(g.nextRescanPolicy('yes', 'https://a.example', true, 0, 0), 'yes:1');
  assert.equal(g.nextRescanPolicy('yes:2', 'https://a.example', true, 0, 0), 'no');  // third miss in a row
});

test('Claude usage is added up for the weekly check', () => {
  const env = fresh({ fetch: () => ({ body: { content: [{ type: 'text', text: '[]' }], stop_reason: 'end_turn', usage: { input_tokens: 8000, output_tokens: 1000 } } }) });
  env.props.CLAUDE_API_KEY = 'test-key';
  env.sandbox.callClaudeApi({ model: 'x', max_tokens: 10, messages: [] });
  env.sandbox.callClaudeApi({ model: 'x', max_tokens: 10, messages: [] });
  assert.deepEqual(JSON.parse(env.props.CLAUDE_USAGE), { since: '2026-12-22', calls: 2, input: 16000, output: 2000 });
});

test('weekly check: a normal week reads "all good"', () => {
  const env = fresh({
    fetch: url => (/resend/.test(url) ? { body: { id: '1' } } : null),
    raw: [
      sourceRow({ url: 'https://thepub.example/events', processed: 'done — 2 events added 2026-12-20', rescan: 'yes' }),
      sourceRow({ url: 'https://lena.example', processed: 'done — 0 events added, 3 confirmed 2026-12-20', rescan: 'monthly', area: 'Saratoga' }),
      sourceRow({ notes: 'Karaoke Fridays at 9', processed: 'done — 1 events added 2026-10-01', rescan: 'no' }),
    ],
    events: ['Bristol', 'Sagamore Beach', 'Somerville', 'Saratoga'].map(area =>
      eventRow({ name: 'Show in ' + area, venue: 'Hall', town: area, date: '2026-12-24', area })),
  });
  env.props.RESEND_API_KEY = 're_test';
  env.props.CLAUDE_USAGE = JSON.stringify({ since: '2026-12-20', calls: 57, input: 456000, output: 57000 });
  const h = env.sandbox.sendHealthReport({ sent: 12, failed: 0, towns: 2, error: '' });
  assert.deepEqual(plain(h.problems), []);
  assert.ok(h.facts.some(f => /3 sources, 2 still being re-read; 2 read in the last 8 days/.test(f)), h.facts.join(' | '));
  assert.ok(h.facts.some(f => /57 pages read, about \$0\.74/.test(f)), h.facts.join(' | '));
  const mail = JSON.parse(env.sent[0].opts.payload);
  assert.deepEqual(mail.to, ['owner@example.com']);
  assert.match(mail.subject, /weekly check: all good$/);
  assert.equal('CLAUDE_USAGE' in env.props, false); // counter starts again
});

test('weekly check: failures and a silent scan are called out', () => {
  const env = fresh({
    fetch: url => (/resend/.test(url) ? { body: { id: '1' } } : null),
    raw: [
      sourceRow({ url: 'https://thepub.example/events', processed: 'error: Claude API error: Your credit balance is too low', rescan: 'yes' }),
      sourceRow({ url: 'https://lena.example', processed: 'done — 1 events added 2026-12-06', rescan: 'yes' }),
      sourceRow({ url: 'https://new.example', processed: '' }),
      sourceRow({ url: 'https://spam.example', processed: 'held — flood guard (run releaseHeld)' }),
    ],
    events: [
      eventRow({ name: 'Show', venue: 'Hall', town: 'Bristol', date: '2026-12-24' }),
      eventRow({ name: 'Spring Gala', venue: 'Hall', town: 'Saratoga', date: '2027-03-01', area: 'Saratoga' }),
    ],
  });
  env.props.RESEND_API_KEY = 're_test';
  env.props.OWNER_EMAIL = 'me@example.com';
  const h = env.sandbox.sendHealthReport({ sent: 3, failed: 1, towns: 1, error: '' });
  const all = h.problems.join(' | ');
  assert.match(all, /No source has been read in the last 8 days/);
  assert.match(all, /1 source failed: https:\/\/thepub\.example\/events — Claude API error: Your credit balance is too low/);
  assert.match(all, /1 submission is being held/);
  assert.match(all, /1 submission has not been processed yet/);
  assert.match(all, /Saratoga has nothing listed/);       // has events, but none this week
  assert.doesNotMatch(all, /Somerville|Sagamore/);         // areas with no events at all are not a fault
  assert.match(all, /1 subscriber email failed/);
  const mail = JSON.parse(env.sent[0].opts.payload);
  assert.deepEqual(mail.to, ['me@example.com']);
  assert.match(mail.subject, /weekly check: \d+ things to look at$/);
});

test('the Wednesday email still goes out, followed by the weekly check', () => {
  const env = fresh({
    fetch: url => (/resend/.test(url) ? { body: { id: '1' } } : null),
    raw: [sourceRow({ url: 'https://thepub.example/events', processed: 'done — 1 events added 2026-12-20', rescan: 'yes' })],
    events: [eventRow({ name: 'Show', venue: 'Hall', town: 'Bristol', date: '2026-12-24' })],
  });
  env.ss.insertSheet('Subscribers').data.push(['Email', 'Town', 'Status'], ['a@example.com', 'Bristol', ''], ['b@example.com', 'Bristol', 'unsubscribed']);
  env.props.RESEND_API_KEY = 're_test';
  env.sandbox.sendWeeklyEmails();
  const to = env.sent.map(s => JSON.parse(s.opts.payload).to[0]);
  assert.deepEqual(to, ['a@example.com', 'owner@example.com']);
});
