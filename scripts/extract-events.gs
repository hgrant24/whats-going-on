/**
 * What's Going On — Event Extraction Script  v5
 * Google Apps Script — paste into your Google Sheet via Extensions → Apps Script
 *
 * Handles three input types from the form:
 *   1. URL  — fetches the page and extracts events
 *   2. Notes — if the text looks like event schedules, sends to Claude directly
 *   3. Image — if a Drive file is uploaded, reads it and uses Claude Vision
 *
 * One-time setup:
 *  1. Open your Google Sheet → Extensions → Apps Script
 *  2. Select all, delete, paste this entire file, Save (Cmd+S)
 *  3. Gear icon → Project Settings → Script Properties → Add:
 *       CLAUDE_API_KEY = sk-ant-...your key...
 *  4. Function dropdown → setupTriggers → Run → approve permissions
 *  5. Function dropdown → authorizeDrive → Run → approve the Drive permission
 *     (REQUIRED for reading uploaded chalkboard/poster photos)
 *  6. Function dropdown → runNow → Run
 *
 * Upgrading from v4 (one row per week for weekly events)? After pasting this
 * file and saving: Deploy → Manage deployments → ✏️ Edit → Version: New version
 * → Deploy. Then Function dropdown → tidyUpEvents → Run (it makes a backup tab
 * first; undoTidyUp puts everything back).
 *
 * If image submissions error with "You do not have permission to call
 * DriveApp.getFileById", run authorizeDrive once and approve the prompt.
 *
 * Weekly check: after the Wednesday email goes out, the script emails YOU a
 * short report — did the Sunday scan run, which sources failed, how many
 * events each area has, and what Claude cost that week. It goes to the account
 * that owns the triggers; to send it elsewhere add a Script Property
 * OWNER_EMAIL. To see it right away: Function dropdown → sendHealthReportNow.
 *
 * Tests: `npm test` in the website repo runs scripts/tests/ against this file.
 */

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════════════════

const CLAUDE_API_KEY_PROP = 'CLAUDE_API_KEY';
const CLAUDE_MODEL        = 'claude-haiku-4-5-20251001';
const APPROVED_SHEET_NAME = 'Approved Events';
const PROCESSED_COL_HDR   = 'Processed';
const DEFAULT_TOWN        = 'Bristol';
const MONTHS_AHEAD        = 3;
const STALE_PROCESSING_MS = 15 * 60 * 1000;
const MAX_IMAGE_BYTES     = 25 * 1024 * 1024; // 25 MB — skip larger images

const APPROVED_HEADERS = [
  'Event name','Venue','Town','Category',
  'Start date','Start time','End time',
  'Recurring?','Recurrence rule','Description',
  'Source link','Last verified','Tags',
  'Cost','Age friendly?','Outdoor?',
  'Image URL','Submitted by','Location',
];

// ═══════════════════════════════════════════════════════════════════════════
// SHEET HELPERS
// ═══════════════════════════════════════════════════════════════════════════

function getOrCreateApprovedSheet(ss) {
  let sheet = ss.getSheetByName(APPROVED_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(APPROVED_SHEET_NAME);
    Logger.log('Created "Approved Events" sheet.');
  }
  // Always reconcile the header row so columns stay correctly labeled.
  // Sheets created by older versions had column R as "Notes" instead of
  // "Submitted by" — this relabels it without touching the data rows.
  const r = sheet.getRange(1, 1, 1, APPROVED_HEADERS.length);
  const current = r.getValues()[0];
  const matches = APPROVED_HEADERS.every((h, i) => (current[i] || '').toString().trim() === h);
  if (!matches) {
    r.setValues([APPROVED_HEADERS]);
    r.setFontWeight('bold');
    r.setBackground('#f0f9ff');
    Logger.log('Reconciled Approved Events header row.');
  }
  return sheet;
}

function getRawSheet(ss) {
  for (const name of ['Form Responses 1','Form responses 1','Responses','Sheet1']) {
    const s = ss.getSheetByName(name);
    if (s) return s;
  }
  return ss.getSheets()[0];
}

function getOrAddProcessedCol(rawSheet) {
  const headers = rawSheet.getRange(1, 1, 1, Math.max(rawSheet.getLastColumn(), 1)).getValues()[0];
  const idx = headers.findIndex(h => h.toString().trim() === PROCESSED_COL_HDR);
  if (idx !== -1) return idx + 1;
  const col = rawSheet.getLastColumn() + 1;
  rawSheet.getRange(1, col).setValue(PROCESSED_COL_HDR).setFontWeight('bold');
  return col;
}

function findCol(headers, ...terms) {
  return headers.findIndex(h => {
    const s = h.toString().toLowerCase().trim();
    return terms.some(t => s === t || s.includes(t));
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// HTML CLEANING
// ═══════════════════════════════════════════════════════════════════════════

function cleanHtmlToText(html) {
  html = html.replace(/<head\b[\s\S]*?<\/head>/gi, ' ');
  html = html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ');
  html = html.replace(/<style\b[\s\S]*?<\/style>/gi, ' ');
  html = html.replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ');
  html = html.replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ');
  html = html.replace(/<\/?(div|section|article|p|h[1-6]|li|tr|td|th|br|hr|blockquote)[^>]*>/gi, '\n');
  html = html.replace(/<[^>]+>/g, ' ');
  html = html.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
             .replace(/&nbsp;/g, ' ').replace(/&mdash;/g, '—').replace(/&#\d+;/g, ' ');
  html = html.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return html;
}

// ═══════════════════════════════════════════════════════════════════════════
// EVENT PATTERN PREPROCESSOR
// ═══════════════════════════════════════════════════════════════════════════

const EVENT_TITLE_RE = /\b(LIVE MUSIC|COMEDY|TRIVIA|KARAOKE|OPEN MIC|BINGO|GAME NIGHT|DJ\b|JAZZ|BLUES|FOLK|ROCK|ACOUSTIC|BAND|ARTIST|PERFORMER|BRUNCH|HAPPY HOUR|POETRY|OPEN JAM|COMEDY NIGHT)\b/i;
const DATE_LINE_RE   = /\b(MON|TUE|WED|THU|FRI|SAT|SUN|MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY|SUNDAY)\b.{0,50}@.{0,30}\d{1,2}:\d{2}/i;

function extractEventChunks(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 2);
  const chunks = [];
  const used = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue;
    if (EVENT_TITLE_RE.test(lines[i]) || DATE_LINE_RE.test(lines[i])) {
      const start = Math.max(0, i - 1);
      const end   = Math.min(lines.length, i + 5);
      chunks.push(lines.slice(start, end).join(' | '));
      for (let j = start; j < end; j++) used.add(j);
    }
  }
  return chunks;
}

function looksLikeEventPage(text) {
  return EVENT_TITLE_RE.test(text) || DATE_LINE_RE.test(text) ||
    /\b(FRIDAY|SATURDAY|SUNDAY)\b.*@\s*\d{1,2}:\d{2}/i.test(text) ||
    /\bno cover\b|\bcover charge\b|\bdoors at\b|\bshowtime\b/i.test(text);
}

// Notes text that looks like structured event schedules
function looksLikeEventSchedule(text) {
  const t = (text || '').trim();
  if (t.length < 12) return false; // ignore trivial notes like "thanks!"
  return (
    /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(t) ||
    /\bevery\b/i.test(t) ||                                  // "every wednesday"
    /\d{1,2}(:\d{2})?\s*(am|pm)\b/i.test(t) ||               // "7pm", "7:30 pm", "7-9pm"
    /\b(music|trivia|open mic|karaoke|bingo|comedy|game night|happy hour|concert|market|festival|show|tasting|brunch|live|night)\b/i.test(t) ||
    /(\n.*){2,}/.test(t)                                     // multi-line = pasted schedule
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// FETCH STRATEGIES
// ═══════════════════════════════════════════════════════════════════════════

function fetchViaJina(url) {
  try {
    const resp = UrlFetchApp.fetch('https://r.jina.ai/' + url, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'Accept': 'text/plain', 'X-Return-Format': 'text' },
    });
    if (resp.getResponseCode() !== 200) return null;
    const text = resp.getContentText().trim();
    if (text.length < 200) return null;
    Logger.log('  Jina: ' + text.length + ' chars');
    return text.substring(0, 25000);
  } catch (e) {
    Logger.log('  Jina failed: ' + e.message);
    return null;
  }
}

function fetchViaWordPressRest(url) {
  try {
    const parsed = new URL(url);
    const base   = parsed.origin;
    const endpoints = [
      base + '/wp-json/wp/v2/pages?slug=events&per_page=5',
      base + '/wp-json/wp/v2/posts?per_page=20&orderby=date&order=desc',
      base + '/wp-json/tribe/events/v1/events?per_page=30',
    ];
    for (const ep of endpoints) {
      try {
        const r = UrlFetchApp.fetch(ep, { muteHttpExceptions: true });
        if (r.getResponseCode() !== 200) continue;
        const items = JSON.parse(r.getContentText());
        if (!Array.isArray(items) || items.length === 0) continue;
        const texts = items.map(item => {
          const rendered = (item.content && item.content.rendered) || item.description || '';
          return cleanHtmlToText(rendered);
        }).join('\n---\n');
        if (texts.length > 300) {
          Logger.log('  WP REST: ' + texts.length + ' chars');
          return texts.substring(0, 25000);
        }
      } catch (_) {}
    }
  } catch (e) {
    Logger.log('  WP REST failed: ' + e.message);
  }
  return null;
}

function fetchViaDirect(url) {
  try {
    const resp = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; WhatsGoingOnBot/1.0)' },
    });
    if (resp.getResponseCode() !== 200) {
      Logger.log('  Direct: HTTP ' + resp.getResponseCode());
      return null;
    }
    const rawHtml = resp.getContentText();
    const cleaned = cleanHtmlToText(rawHtml);
    Logger.log('  Direct: raw=' + rawHtml.length + ' → cleaned=' + cleaned.length);
    return cleaned.substring(0, 30000);
  } catch (e) {
    Logger.log('  Direct fetch error: ' + e.message);
    return null;
  }
}

function fetchPageText(url) {
  Logger.log('Fetching URL: ' + url);
  const jina = fetchViaJina(url);
  if (jina && jina.length > 300) return jina;
  const wp = fetchViaWordPressRest(url);
  if (wp && wp.length > 300) return wp;
  return fetchViaDirect(url);
}

// ═══════════════════════════════════════════════════════════════════════════
// DRIVE IMAGE HELPERS
// ═══════════════════════════════════════════════════════════════════════════

function isDriveUrl(value) {
  return /drive\.google\.com/i.test(value);
}

function extractDriveFileId(url) {
  const m1 = url.match(/[?&]id=([^&\s,]+)/);
  if (m1) return m1[1];
  const m2 = url.match(/\/file\/d\/([^/\s,]+)/);
  if (m2) return m2[1];
  return null;
}

function fetchDriveImageAsBase64(fileId) {
  const file = DriveApp.getFileById(fileId);
  const size = file.getSize();
  if (size > MAX_IMAGE_BYTES) {
    Logger.log('  Image too large (' + Math.round(size / 1024) + ' KB) — skipping');
    return null;
  }
  const blob     = file.getBlob();
  const bytes    = blob.getBytes();
  const base64   = Utilities.base64Encode(bytes);
  let mimeType   = blob.getContentType() || 'image/jpeg';
  const allowed  = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
  if (!allowed.includes(mimeType)) mimeType = 'image/jpeg';
  Logger.log('  Image: ' + file.getName() + ' (' + mimeType + ', ' + Math.round(size / 1024) + ' KB)');
  return { base64, mimeType };
}

// ═══════════════════════════════════════════════════════════════════════════
// CLAUDE API
// ═══════════════════════════════════════════════════════════════════════════

function buildPrompt(pageText, sourceUrl, isRetry, defaultTown) {
  const town       = defaultTown || DEFAULT_TOWN;
  const tz         = 'America/New_York';
  const today      = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const year       = today.substring(0, 4);
  const endDate    = new Date();
  endDate.setMonth(endDate.getMonth() + MONTHS_AHEAD);
  const endDateStr = Utilities.formatDate(endDate, tz, 'yyyy-MM-dd');
  const retryNote  = isRetry
    ? '\n\nIMPORTANT: The content clearly contains event listings. You MUST extract each event title and its date/time. Do NOT return [] unless there are truly zero event title + date pairs.'
    : '';

  return `You extract events from venue/restaurant websites for a local community events guide for the ${town} area.

Today: ${today} (year: ${year}). Extract events from ${today} through ${endDateStr}.

Source: ${sourceUrl}
---
${pageText}
---

Rules:
- Extract ALL events: live music, trivia, open mic, karaoke, bingo, comedy, game nights, markets, themed nights, etc.
- IMPORTANT — for events that repeat WEEKLY (e.g. "Trivia every Tuesday 7pm"), return ONLY ONE object with isRecurring:true, weekday set (e.g. "Tuesday") and startDate EMPTY. Do NOT list out individual dates — the site works them out. Put the day(s) in recurrenceRule too, plus any season or end date the page gives (e.g. "Every Saturday, Jan 30 – Mar 27, 2027", "Every Thursday through November 5"). If it runs on several days, ONE object with every day in recurrenceRule (e.g. "Every Friday & Saturday at 9 PM").
- isRecurring is ONLY for things on a repeating weekly/monthly pattern. An event on one date, or a short run of specific dates, is NOT recurring — list each date as its own one-time event.
- NAMES: use the plain event name exactly as the venue would say it, the same way every time — no day-of-week prefix ("WEDNESDAYS: Trivia" → "Trivia"), no dates in the name.
- SKIP password-protected or members-only placeholder entries (titles starting "Protected:" or "Private:").
- NOT EVENTS — leave these out completely: a venue's opening hours or regular service ("Open daily 11:30–9", "Dinner Service", "Lunch Service", "Kitchen open until 10", "Winter Hours"), and a room or space simply being open ("Tasting Room", "Rooftop Bar", "Patio open Fri–Sun", "The Cafe"). Something is an event only if there is something specific to do, see or get at that time beyond the place being open. If the page gives only hours and a description of the venue, return [].
- HAPPY HOURS & drink/food specials (e.g. "$1 oysters Mon–Fri 3–6", "half-price apps weekdays"): return ONE object per venue with category:"Happy Hour", isRecurring:true, weekday EMPTY (even if it runs on specific days), startDate empty, recurrenceRule holding the full day schedule (e.g. "Mon–Fri 3–6 PM"), and description listing the actual deals. Do NOT split a multi-day happy hour into per-day objects. A general specials menu ("Daily Specials", "Weekly Specials") belongs in this same Happy Hour object, not in a separate event.
- WEEKLY FOOD & DRINK DEALS with their own name ("Taco Tuesday", "Wing Night", "Kids Eat Free", "$10 Burger Mondays", "BOGO Wednesdays") are also category:"Happy Hour" — never "Food/Drink". Give each its own object: isRecurring:true, startDate empty, the day(s) in recurrenceRule, the deal and price in description. "Food/Drink" is only for things that happen (food trucks, tastings, ticketed dinners, brunch with live music), not for a price on the menu.
- For ONE-TIME events with a specific date, set startDate and leave weekday empty.
- YEAR: use the year printed on the page. For dates with only month+day — use ${year}; use ${parseInt(year) + 1} ONLY if that lands inside the window above, otherwise skip the event.
- NEVER change a date's month or move a past date into the future. If the page is about a season or year that is already over (e.g. a summer ${year} series when today is ${today}), those events are finished — leave them out (return [] if that is everything on the page).
- Skip any one-time event whose date is before ${today}. Include today's events.
- ORDER the output chronologically, SOONEST upcoming events FIRST. If the page has a very large number of events (e.g. a long concert series), prioritize the next ~8 weeks — list those first so the most relevant upcoming events are never dropped.
- Infer venue name from page title or context if not explicit. Default town: ${town}.
- Cost: "Free", "$X", or empty string.${retryNote}

Return ONLY a JSON array, no markdown, no prose. Schema per object:
{
  "name": "event title",
  "venue": "establishment name",
  "town": "specific town or neighborhood, e.g. ${town}",
  "category": "Trivia | Live Music | Food/Drink | Happy Hour | Sports/League | Market | Family | Comedy | Arts/Culture | Other",
  "startDate": "YYYY-MM-DD (one-time events only, else empty)",
  "weekday": "Monday..Sunday (recurring weekly events only, else empty)",
  "startTime": "HH:MM (24h) or empty",
  "endTime": "HH:MM (24h) or empty",
  "isRecurring": true|false,
  "recurrenceRule": "e.g. Every Tuesday at 7 PM — must name the day(s); or empty",
  "description": "1–2 sentences or empty",
  "cost": "Free | $X | empty",
  "ageFriendly": true|false|null,
  "outdoor": true|false|null
}
If no events found after genuinely searching, return [].`;
}

function buildImagePrompt(sourceLabel, defaultTown) {
  const town       = defaultTown || DEFAULT_TOWN;
  const tz         = 'America/New_York';
  const today      = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const year       = today.substring(0, 4);
  const endDate    = new Date();
  endDate.setMonth(endDate.getMonth() + MONTHS_AHEAD);
  const endDateStr = Utilities.formatDate(endDate, tz, 'yyyy-MM-dd');

  return `You extract events from photos of chalkboards, event posters, flyers, menus, and signage for a local community events guide for the ${town} area.

Today: ${today} (year: ${year}). Extract events from ${today} through ${endDateStr}.

Source: ${sourceLabel}

Carefully read the image and extract ALL visible events:
- Live music, bands, DJs, artists
- Trivia nights, game nights, bingo, karaoke, open mic, comedy
- Special dinners, tastings, food events, markets, art shows
- Happy hours and drink/food specials
- Any community or recurring weekly/monthly events

Rules:
- IMPORTANT — for events that repeat WEEKLY (e.g. "Every Tuesday"), return ONLY ONE object with isRecurring:true, weekday set (e.g. "Tuesday") and startDate EMPTY. Do NOT list out individual dates. Put the day(s) in recurrenceRule too, plus any end date shown (e.g. "Every Thursday through November 5").
- NAMES: use the plain event name — no day-of-week prefix ("WEDNESDAYS: Trivia" → "Trivia").
- NOT EVENTS — leave these out completely: opening hours or regular service ("Open daily 11:30–9", "Dinner Service", "Kitchen open until 10") and a room or space simply being open ("Tasting Room", "Patio open Fri–Sun"). Something is an event only if there is something specific to do, see or get at that time beyond the place being open.
- HAPPY HOURS & drink/food specials: return ONE object per venue with category:"Happy Hour", isRecurring:true, weekday EMPTY, startDate empty, recurrenceRule holding the full day schedule (e.g. "Mon–Fri 3–6 PM"), and description listing the actual deals. Do NOT split a multi-day happy hour into per-day objects.
- WEEKLY FOOD & DRINK DEALS with their own name ("Taco Tuesday", "Wing Night", "Kids Eat Free", "$10 Burger Mondays") are also category:"Happy Hour" — never "Food/Drink". Give each its own object: isRecurring:true, startDate empty, the day(s) in recurrenceRule, the deal and price in description.
- For ONE-TIME events with a specific date, set startDate and leave weekday empty.
- YEAR: use the year shown. If only month+day is shown, use ${year}; use ${parseInt(year) + 1} ONLY if that lands inside the window above, otherwise skip it. Never change a date's month or move a past date into the future.
- Skip any one-time event whose date is before ${today}. ORDER the output soonest upcoming first.
- Infer venue from any logos/name visible in the image. Default town: ${town}.
- Cost: "Free", "$X", or empty string.

Return ONLY a JSON array, no markdown, no prose. Schema per object:
{
  "name": "event title",
  "venue": "establishment name",
  "town": "specific town or neighborhood, e.g. ${town}",
  "category": "Trivia | Live Music | Food/Drink | Happy Hour | Sports/League | Market | Family | Comedy | Arts/Culture | Other",
  "startDate": "YYYY-MM-DD (one-time events only, else empty)",
  "weekday": "Monday..Sunday (recurring weekly events only, else empty)",
  "startTime": "HH:MM (24h) or empty",
  "endTime": "HH:MM (24h) or empty",
  "isRecurring": true|false,
  "recurrenceRule": "e.g. Every Tuesday at 7 PM — must name the day(s); or empty",
  "description": "1–2 sentences or empty",
  "cost": "Free | $X | empty",
  "ageFriendly": true|false|null,
  "outdoor": true|false|null
}
If no events visible, return [].`;
}

function callClaudeApi(payload) {
  const apiKey = PropertiesService.getScriptProperties().getProperty(CLAUDE_API_KEY_PROP);
  if (!apiKey) throw new Error('CLAUDE_API_KEY not set in Script Properties.');

  const resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  const body = JSON.parse(resp.getContentText());
  if (body.error) throw new Error('Claude API error: ' + body.error.message);
  if (!body.content || !body.content[0] || typeof body.content[0].text !== 'string') {
    Logger.log('Unexpected API response: ' + resp.getContentText().substring(0, 600));
    throw new Error('Claude returned no text content.');
  }

  noteUsage_(body.usage);
  const continuation = body.content[0].text.trim();
  Logger.log('  Claude stop_reason=' + body.stop_reason + ', length=' + continuation.length);
  Logger.log('  Claude (first 400 chars):\n' + continuation.substring(0, 400));
  // stop_reason "max_tokens" means the JSON was truncated — extractJsonArray repairs it.
  return extractJsonArray(continuation);
}

// Running total of Claude usage since the last weekly check email, so the
// email can say what the week cost. Never allowed to break a scan.
const USAGE_PROP = 'CLAUDE_USAGE';
const PRICE_IN_PER_MTOK  = 1; // Claude Haiku 4.5, US dollars per million tokens
const PRICE_OUT_PER_MTOK = 5;

function noteUsage_(usage) {
  try {
    if (!usage) return;
    const props = PropertiesService.getScriptProperties();
    const u = JSON.parse(props.getProperty(USAGE_PROP) || '{}');
    u.since  = u.since || todayIso_();
    u.calls  = (u.calls  || 0) + 1;
    u.input  = (u.input  || 0) + (usage.input_tokens || 0) +
               (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    u.output = (u.output || 0) + (usage.output_tokens || 0);
    props.setProperty(USAGE_PROP, JSON.stringify(u));
  } catch (err) {
    Logger.log('  (usage not recorded: ' + err.message + ')');
  }
}

function extractJsonArray(text) {
  const tryParse = (s) => {
    try { const r = JSON.parse(s); return Array.isArray(r) ? r : null; } catch (_) { return null; }
  };

  // 1. Standard strategies (prefill continuation, echoed array, stripped fences)
  const candidates = [
    '[' + text,
    text,
    text.replace(/^```json?\s*/i, '').replace(/\s*```$/i, '').trim(),
  ];
  for (const c of candidates) {
    const r = tryParse(c);
    if (r) return r;
    const s = c.indexOf('['), e = c.lastIndexOf(']');
    if (s !== -1 && e > s) {
      const r2 = tryParse(c.slice(s, e + 1));
      if (r2) return r2;
    }
  }

  // 2. Repair a TRUNCATED array (response hit max_tokens mid-object).
  //    Keep everything up to the last complete "}" and close the array.
  const full     = '[' + text;
  const start    = full.indexOf('[');
  const lastObj  = full.lastIndexOf('}');
  if (start !== -1 && lastObj > start) {
    const repaired = tryParse(full.slice(start, lastObj + 1) + ']');
    if (repaired && repaired.length > 0) {
      Logger.log('  ⚠ Recovered ' + repaired.length + ' events from a truncated response.');
      return repaired;
    }
  }

  Logger.log('All JSON strategies failed. Raw:\n' + text);
  throw new Error('Could not parse Claude response as JSON.');
}

/** Extract events from a fetched page text */
function callClaude(pageText, sourceUrl, defaultTown) {
  const chunks = extractEventChunks(pageText);
  let textToSend = pageText;
  if (chunks.length > 0) {
    textToSend = ('EXTRACTED EVENT BLOCKS:\n' + chunks.join('\n') + '\n\nFULL PAGE TEXT:\n' + pageText).substring(0, 30000);
    Logger.log('  Preprocessor found ' + chunks.length + ' event chunks.');
  }

  let events = callClaudeApi({
    model: CLAUDE_MODEL,
    max_tokens: 8192,
    messages: [
      { role: 'user', content: buildPrompt(textToSend, sourceUrl, false, defaultTown) },
      { role: 'assistant', content: '[' },
    ],
  });
  Logger.log('  Text pass 1: ' + events.length + ' events');

  if (events.length === 0 && looksLikeEventPage(pageText)) {
    Logger.log('  Page looks like events but got [] — retrying...');
    Utilities.sleep(1500);
    events = callClaudeApi({
      model: CLAUDE_MODEL,
      max_tokens: 8192,
      messages: [
        { role: 'user', content: buildPrompt(textToSend, sourceUrl, true, defaultTown) },
        { role: 'assistant', content: '[' },
      ],
    });
    Logger.log('  Text pass 2 (retry): ' + events.length + ' events');
  }
  return events;
}

/** Extract events from pasted notes text */
function callClaudeWithNotes(notes, sourceLabel, defaultTown) {
  Logger.log('  Sending notes text to Claude (' + notes.length + ' chars)');
  return callClaudeApi({
    model: CLAUDE_MODEL,
    max_tokens: 8192,
    messages: [
      { role: 'user', content: buildPrompt(notes, sourceLabel + ' (pasted notes)', false, defaultTown) },
      { role: 'assistant', content: '[' },
    ],
  });
}

/** Extract events from a Drive image (chalkboard / poster photo) */
function callClaudeWithImage(base64, mimeType, sourceLabel, defaultTown) {
  Logger.log('  Sending image to Claude Vision (' + mimeType + ')');
  return callClaudeApi({
    model: CLAUDE_MODEL,
    max_tokens: 8192,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } },
          { type: 'text', text: buildImagePrompt(sourceLabel, defaultTown) },
        ],
      },
      { role: 'assistant', content: '[' },
    ],
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// SHARED RULES — keep these in step with the website (lib/*.ts)
// ═══════════════════════════════════════════════════════════════════════════

const EASTERN = 'America/New_York';

// A weekly event is stored ONCE (no start date, Recurring = Yes, rule like
// "Every Wednesday"). The website turns that one row into upcoming dates, and
// shows it only while its source keeps confirming it:
const RECURRING_FRESH_DAYS        = 75;  // web pages (re-read every 1–5 weeks)
const RECURRING_FRESH_DAYS_MANUAL = 120; // flyers / photos / typed notes (can't be re-read)
const RECURRING_KEEP_DAYS         = 150; // after this long unconfirmed, the row is deleted

// ── Areas ("hubs"): which towns belong to which page ───────────────────────
const HUBS = [
  { name: 'Bristol', towns: [
      'bristol','warren','barrington','tiverton','little compton','newport','portsmouth',
      'middletown','jamestown','providence','east providence','riverside','pawtucket',
      'fall river','swansea','somerset','seekonk','rehoboth','wakefield',
    ], domains: [] },
  { name: 'Sagamore Beach', towns: [
      'sagamore beach','sagamore','bourne','buzzards bay','onset','sandwich','plymouth',
      'hyannis','barnstable','falmouth','mashpee','yarmouth','dennis','wareham','marion',
      'mattapoisett','new bedford','cape cod','kingston','duxbury',
    ], domains: ['gpubrestaurants.com','eastbaygrille.com','sandwichartsalliance.org','ciscokitchenbar.com'] },
  { name: 'Somerville', towns: [
      'somerville','cambridge','boston','medford','arlington','charlestown','allston',
      'brighton','brookline','malden','everett',
    ], domains: [] },
  { name: 'Saratoga', towns: [
      'saratoga springs','saratoga','lake george','ballston spa','glens falls',
      'schuylerville','malta','clifton park','queensbury','wilton',
    ], domains: [] },
];
const DEFAULT_HUB = 'Bristol';

function normTown_(town) {
  return (town || '').toString().toLowerCase()
    .replace(/,\s*(ri|ma|ny|ct|nh|rhode island|massachusetts|new york)\.?\s*$/i, '')
    .replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// The area a town belongs to, or '' when it isn't on any list.
function hubFromTown_(townRaw) {
  const town = normTown_(townRaw);
  if (!town) return '';
  let best = '', bestLen = 0;
  HUBS.forEach(function (hub) {
    hub.towns.forEach(function (t) {
      if ((town === t || town.indexOf(t + ' ') === 0 || town.slice(-(t.length + 1)) === ' ' + t) && t.length > bestLen) {
        best = hub.name; bestLen = t.length;
      }
    });
  });
  return best;
}

function hubFromDomain_(src) {
  const s = (src || '').toString().toLowerCase();
  for (let i = 0; i < HUBS.length; i++) {
    if (HUBS[i].domains.some(function (d) { return s.indexOf(d) !== -1; })) return HUBS[i].name;
  }
  return '';
}

function hubByName_(name) {
  const n = (name || '').toString().trim().toLowerCase();
  for (let i = 0; i < HUBS.length; i++) if (HUBS[i].name.toLowerCase() === n) return HUBS[i].name;
  return '';
}

// Best single guess for one row on its own.
function hubForRow(town, src) {
  return hubFromTown_(town) || hubFromDomain_(src) || DEFAULT_HUB;
}

// ── Dates ──────────────────────────────────────────────────────────────────
function todayIso_() { return Utilities.formatDate(new Date(), EASTERN, 'yyyy-MM-dd'); }

function pad2_(n) { return ('0' + n).slice(-2); }

// Any date cell → 'YYYY-MM-DD' ('' when blank or unreadable).
function isoDate_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, EASTERN, 'yyyy-MM-dd');
  const s = (v || '').toString().trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + '-' + pad2_(m[2]) + '-' + pad2_(m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return m[3] + '-' + pad2_(m[1]) + '-' + pad2_(m[2]);
  return '';
}

function addDays_(iso, days) {
  const p = iso.split('-').map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2] + days)).toISOString().slice(0, 10);
}
function weekdayOf_(iso) {
  const p = iso.split('-').map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
}
function daysBetween_(a, b) {
  const t = function (s) { const p = s.split('-').map(Number); return Date.UTC(p[0], p[1] - 1, p[2]); };
  return Math.round((t(b) - t(a)) / 86400000);
}

// '7:00 PM' / '19:00' / '19:00:00' → '19:00' ('' when blank)
function normTime_(v) {
  const s = (v || '').toString().trim().toLowerCase();
  const m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/);
  if (!m) return '';
  let h = parseInt(m[1], 10);
  if (m[3] === 'pm' && h < 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  return pad2_(h) + ':' + m[2];
}

// ── Which days does a rule run on? ─────────────────────────────────────────
const DAY_NAMES = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const DAY_IDX_  = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
// A real day name or abbreviation — NOT any word that merely starts with one
// ("Sunset", "Monthly", "Friendly", "Wedding" must not count as days).
const DAY_RE_ = '(sun|mon|tue|wed|thu|fri|sat)(?:day|sday|nesday|rsday|urday|s|rs|r)?s?\\.?';
const FULL_DAY_NAME_ = /\b(sun|mon|tues|wednes|thurs|fri|satur)days?\b/i;

// "Mon–Fri 3–6 PM", "Every Thursday", "Daily", "Weekends" → sorted day numbers (0 = Sunday)
function parseDays_(text) {
  const t = (text || '').toString().toLowerCase();
  if (!t.trim()) return [];
  if (/\b(daily|every ?day|all week|7 days)\b/.test(t)) return [0, 1, 2, 3, 4, 5, 6];
  const days = {};
  if (/\bweekdays?\b/.test(t)) [1, 2, 3, 4, 5].forEach(function (d) { days[d] = true; });
  if (/\bweekends?\b/.test(t)) [0, 6].forEach(function (d) { days[d] = true; });

  const range = new RegExp('\\b' + DAY_RE_ + '\\s*(?:[-\u2013\u2014]|to\\s|through\\s|thru\\s)\\s*' + DAY_RE_ + '\\b', 'g');
  const consumed = [];
  let m;
  while ((m = range.exec(t))) {
    let d = DAY_IDX_[m[1]];
    const end = DAY_IDX_[m[2]];
    if (d === undefined || end === undefined) continue;
    days[d] = true;
    let guard = 0;
    while (d !== end && guard++ < 7) { d = (d + 1) % 7; days[d] = true; }
    consumed.push([m.index, m.index + m[0].length]);
  }
  const single = new RegExp('\\b' + DAY_RE_ + '\\b', 'g');
  while ((m = single.exec(t))) {
    const pos = m.index;
    if (consumed.some(function (c) { return pos >= c[0] && pos < c[1]; })) continue;
    days[DAY_IDX_[m[1]]] = true;
  }
  return Object.keys(days).map(Number).sort(function (a, b) { return a - b; });
}

// → { days: [..], nth: [..] | null }, or null when the rule can't be put on
// specific dates ("every other week", "monthly", no weekday at all).
function parseSchedule_(rule) {
  const t = (rule || '').toString().toLowerCase();
  if (!t.trim()) return null;
  if (/\b(every other|bi-?weekly|alternat|fortnight)/.test(t)) return null;
  const days = parseDays_(t);
  if (days.length === 0) return null;
  const nth = [];
  if (/\b(first|1st)\b/.test(t))  nth.push(1);
  if (/\b(second|2nd)\b/.test(t)) nth.push(2);
  if (/\b(third|3rd)\b/.test(t))  nth.push(3);
  if (/\b(fourth|4th)\b/.test(t)) nth.push(4);
  if (/\blast\b/.test(t))         nth.push(-1);
  if (nth.length > 0) return { days: days, nth: nth };
  if (/\bmonthly\b/.test(t)) return null;
  return { days: days, nth: null };
}

function isNthWeekday_(iso, nth) {
  const day = Number(iso.slice(8, 10));
  if (nth.indexOf(Math.ceil(day / 7)) !== -1) return true;
  if (nth.indexOf(-1) !== -1) return addDays_(iso, 7).slice(5, 7) !== iso.slice(5, 7);
  return false;
}

// ── Seasons: "Every Saturday, Jan 30 – Mar 27, 2027", "through November 5" ──
const MONTHS_ = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_RE_ = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';

function isoYmd_(y, m, d) { return y + '-' + pad2_(m) + '-' + pad2_(d); }

// The dates a repeating event is limited to: { start, end } (either may be
// null), or null when the rule names no dates. `ref` (when the rule was
// written) fills in a missing year.
function ruleWindow_(rule, ref) {
  const t = (rule || '').toString().toLowerCase();
  if (!t.trim()) return null;
  const re = new RegExp(
    '\\b' + MONTH_RE_ + '\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*[-\u2013\u2014]\\s*(\\d{1,2})(?:st|nd|rd|th)?(?![\\d:]|\\s*(?:am|pm)))?(?:,?\\s*(\\d{4}))?',
    'g');
  const hits = [];
  let match;
  while ((match = re.exec(t))) {
    const m = MONTHS_[match[1]];
    const y = match[4] ? Number(match[4]) : null;
    hits.push({ m: m, d: Number(match[2]), y: y, pos: match.index });
    if (match[3]) hits.push({ m: m, d: Number(match[3]), y: y, pos: match.index });
  }
  if (hits.length === 0) return null;

  for (let i = hits.length - 1; i >= 0; i--) {
    if (hits[i].y !== null) continue;
    let later = null;
    for (let j = i + 1; j < hits.length; j++) { if (hits[j].y !== null) { later = hits[j]; break; } }
    if (later) hits[i].y = hits[i].m > later.m ? later.y - 1 : later.y;
  }
  const refYear = Number(ref.slice(0, 4));
  for (let i = 0; i < hits.length; i++) {
    if (hits[i].y !== null) continue;
    if (i === 0) {
      let best = refYear;
      [refYear - 1, refYear, refYear + 1].forEach(function (y) {
        if (Math.abs(daysBetween_(ref, isoYmd_(y, hits[0].m, hits[0].d))) <
            Math.abs(daysBetween_(ref, isoYmd_(best, hits[0].m, hits[0].d)))) best = y;
      });
      hits[0].y = best;
    } else {
      hits[i].y = hits[i - 1].y;
    }
  }
  for (let i = 1; i < hits.length; i++) {
    const a = hits[i - 1], b = hits[i];
    if (isoYmd_(b.y, b.m, b.d) < isoYmd_(a.y, a.m, a.d)) b.y = a.y + 1;
  }
  const first = hits[0], last = hits[hits.length - 1];
  const firstISO = isoYmd_(first.y, first.m, first.d);
  const lastISO  = isoYmd_(last.y, last.m, last.d);
  if (hits.length >= 2) return { start: firstISO, end: lastISO };
  const before = t.slice(0, first.pos);
  if (/\b(through|thru|until|till|til|ends?|ending|to)\s*$/.test(before)) return { start: null, end: firstISO };
  if (/\b(starting|starts?|from|beginning|begins?|since|after)\s*$/.test(before)) return { start: firstISO, end: null };
  return { start: firstISO, end: firstISO };
}

// Months an event skips: "3rd Saturday of the month, no event in December"
function skippedMonths_(rule) {
  const t = (rule || '').toString().toLowerCase();
  const out = [];
  const re = new RegExp('\\b(?:no|not|except|excluding|skips?)\\b[^.;]{0,40}?\\b' + MONTH_RE_, 'g');
  let m;
  while ((m = re.exec(t))) out.push(MONTHS_[m[1]]);
  return out;
}

function inSeason_(rule, ref, date) {
  const w = ruleWindow_(rule, ref);
  if (w) {
    if (w.start && date < w.start) return false;
    if (w.end && date > w.end) return false;
  }
  return skippedMonths_(rule).indexOf(Number(date.slice(5, 7))) === -1;
}

// ── Guard against made-up dates ─────────────────────────────────────────────
// Re-reading an old page ("Summer Concerts 2026" in December) can tempt the
// model into moving last season's dates into the future. Every one-off date
// is therefore checked against the page's own text before it is saved.
const MONTH_NAMES_ = ['january','february','march','april','may','june','july','august','september','october','november','december'];

// Every written-out date on the page: [{ m, d, y|null }] — "July 5, 2026",
// "Jul. 5th", "5 July", "7/5/26", "2026-07-05".
function datesOnPage_(text) {
  const t = (text || '').toString().toLowerCase();
  const out = [];
  let m;
  const md = new RegExp('\\b' + MONTH_RE_ + ',?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*(?::\\d|am\\b|pm\\b))(?:,?\\s+(\\d{4})\\b)?', 'g');
  while ((m = md.exec(t))) out.push({ m: MONTHS_[m[1]], d: Number(m[2]), y: m[3] ? Number(m[3]) : null });
  const dm = new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?' + MONTH_RE_ + '(?:,?\\s+(\\d{4})\\b)?', 'g');
  while ((m = dm.exec(t))) out.push({ m: MONTHS_[m[2]], d: Number(m[1]), y: m[3] ? Number(m[3]) : null });
  const num = /(^|[^\d\/.])(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?(?![\d\/])/g;
  while ((m = num.exec(t))) {
    const y = m[4] ? (m[4].length === 2 ? 2000 + Number(m[4]) : Number(m[4])) : null;
    out.push({ m: Number(m[2]), d: Number(m[3]), y: y });
  }
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
  while ((m = iso.exec(t))) out.push({ m: Number(m[2]), d: Number(m[3]), y: Number(m[1]) });
  return out.filter(function (x) { return x.m >= 1 && x.m <= 12 && x.d >= 1 && x.d <= 31; });
}

// Is the page only about dates that are already over? (Needs several dated
// entries WITH years, none of them upcoming.)
function pageIsOver_(pageDates, today) {
  const withYear = pageDates.filter(function (x) { return x.y; });
  if (withYear.length < 3) return false;
  const cutoff = addDays_(today, -1);
  return !withYear.some(function (x) { return isoYmd_(x.y, x.m, x.d) >= cutoff; });
}

// Holidays a page may name instead of writing the date ("New Year's Day –
// Polar Dive"). Returns a pattern for the holiday that falls on isoDay, or ''.
function holidayPattern_(isoDay) {
  const p = isoDay.split('-').map(Number);
  const y = p[0], m = p[1], d = p[2];
  const dow = weekdayOf_(isoDay);
  const nth = Math.ceil(d / 7);
  const last = addDays_(isoDay, 7).slice(5, 7) !== isoDay.slice(5, 7);
  if (m === 1 && d === 1)   return "new year.?s day|new years day|nyd\\b";
  if (m === 12 && d === 31) return "new year.?s eve|new years eve|nye\\b";
  if (m === 12 && d === 24) return 'christmas eve';
  if (m === 12 && d === 25) return 'christmas';
  if (m === 2 && d === 14)  return 'valentine';
  if (m === 3 && d === 17)  return 'st\\.? patrick|saint patrick|st\\.? paddy';
  if (m === 5 && d === 5)   return 'cinco de mayo';
  if (m === 6 && d === 19)  return 'juneteenth';
  if (m === 7 && d === 4)   return 'fourth of july|4th of july|independence day';
  if (m === 10 && d === 31) return 'halloween';
  if (m === 11 && d === 11) return 'veterans day|veteran.?s day';
  if (m === 1 && dow === 1 && nth === 3)  return 'mlk|martin luther king';
  if (m === 2 && dow === 1 && nth === 3)  return 'presidents.? day|president.?s day';
  if (m === 5 && dow === 0 && nth === 2)  return 'mother.?s day';
  if (m === 5 && dow === 1 && last)       return 'memorial day';
  if (m === 6 && dow === 0 && nth === 3)  return 'father.?s day';
  if (m === 9 && dow === 1 && nth === 1)  return 'labor day';
  if (m === 11 && dow === 4 && nth === 4) return 'thanksgiving';
  if (m === 11 && dow === 5 && d > 1 && Math.ceil((d - 1) / 7) === 4) return 'black friday';
  // Easter Sunday (Gregorian computus)
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const i = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const k = Math.floor((a + 11 * h + 22 * i) / 451);
  const em = Math.floor((h + i - 7 * k + 114) / 31), ed = ((h + i - 7 * k + 114) % 31) + 1;
  if (m === em && d === ed) return 'easter';
  return '';
}

// 'ok' | 'wrong-year' (the page gives that day with a different year) |
// 'not-on-page' (the page writes its dates out, and this isn't one of them).
function checkDateAgainstPage_(isoDay, text, pageDates, today) {
  const p = isoDay.split('-').map(Number);
  const same = pageDates.filter(function (x) { return x.m === p[1] && x.d === p[2]; });
  if (same.length) {
    return same.some(function (x) { return !x.y || x.y === p[0]; }) ? 'ok' : 'wrong-year';
  }
  // Pages that don't write dates out (calendar grids, "this Friday") can't be checked
  if (pageDates.length < 5) return 'ok';
  const t = (text || '').toString().toLowerCase();
  const holiday = holidayPattern_(isoDay);
  if (holiday && new RegExp('\\b(' + holiday + ')').test(t)) return 'ok';
  const ahead = daysBetween_(today, isoDay);
  if (ahead >= 0 && ahead <= 8) {
    const day = DAY_NAMES[weekdayOf_(isoDay)].toLowerCase();
    if (new RegExp('\\b(tonight|today|tomorrow|' + day + '|' + day.slice(0, 3) + ')\\b').test(t)) return 'ok';
  }
  return 'not-on-page';
}

// Drop one-off events whose dates the page doesn't back up. Weekly (undated)
// events pass through. Returns the events that are safe to save.
function dropMadeUpDates_(events, pageText, today) {
  const pageDates = datesOnPage_(pageText);
  const over = pageIsOver_(pageDates, today);
  return events.filter(function (e) {
    const day = isoDate_(e && e.startDate);
    if (!day) {
      // Weekly event: fine unless its season has ended, or the whole page is
      // about the past and the "weekly" event is tied to those dates.
      const w = ruleWindow_(e && e.recurrenceRule, today);
      if (w && w.end && w.end < today) { Logger.log('  skipped (season is over): ' + e.name); return false; }
      if (over && w) { Logger.log('  skipped (page is about past dates): ' + e.name); return false; }
      return true;
    }
    if (over) { Logger.log('  skipped (page is about past dates): ' + e.name + ' ' + day); return false; }
    const verdict = checkDateAgainstPage_(day, pageText, pageDates, today);
    if (verdict !== 'ok') { Logger.log('  skipped (' + verdict + '): ' + e.name + ' ' + day); return false; }
    return true;
  });
}

// ── "Is this the same event?" ──────────────────────────────────────────────
// The same event comes back worded differently each time a page is read
// ("Trivia", "Trivia Night", "WEDNESDAYS: Trivia").
const STOP_WORDS_ = {};
('the a an at with and of in on for to by live weekly every night nights hosted featuring feat ft presents ' +
 'day days week sunday monday tuesday wednesday thursday friday saturday ' +
 'sundays mondays tuesdays wednesdays thursdays fridays saturdays').split(' ').forEach(function (w) { STOP_WORDS_[w] = true; });

function norm_(s) {
  return (s || '').toString().toLowerCase().replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

// "WEDNESDAYS: Trivia" → "Trivia"
function cleanName_(name) {
  const n = (name || '').toString();
  return n.replace(/^\s*(sun|mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?)days?\s*[:\-\u2013\u2014]\s*/i, '').trim() || n.trim();
}

// Password-protected / members-only pages a site leaks into its event feed.
function isJunkName_(name) {
  return /^\s*(protected|private)\s*:/i.test((name || '').toString());
}

// ── Not events: when a place is open ────────────────────────────────────────
// "Dinner Service", "Open Daily", "Winter Hours", "Tasting Room", "Rooftop Bar
// — open from 1 PM" say when a venue is open, not that something is on. The
// prompt tells Claude to leave them out; this catches the ones it returns
// anyway. Only undated (weekly / ongoing) entries are checked: a one-off such
// as "Christmas Eve Dinner Service" on a date is a real event.
const DAY_WORD_ = '(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?s?';
const MEAL_WORD_ = '(?:breakfast|brunch|lunch|dinner)';
const HOURS_NAME_RES_ = [
  // "Dinner Service", "Lunch & Dinner Service", "Open Daily Service"
  new RegExp('^(?:open\\s+)?(?:daily\\s+)?(?:' + MEAL_WORD_ + '|bar|kitchen|dining|food|table|counter|take-?out|takeaway|dine-?in|daily|regular|full|restaurant)' +
             '(?:\\s*(?:&|and|/|\\+)\\s*(?:' + MEAL_WORD_ + '|bar|take-?out))?\\s+service$'),
  // "Open Daily", "Open 7 Days", "Open for Lunch", "Now Open Thursday–Sunday"
  new RegExp('^(?:we(?:\'re| are)\\s+|now\\s+)?open\\s+(?:daily|every\\s*day|year[\\s-]*round|7\\s+days|seven\\s+days|late|hours|' +
             'for\\s+(?:the\\s+season|business|' + MEAL_WORD_ + '|dine|take|indoor|outdoor|coffee|drinks)|' + DAY_WORD_ + '\\b|\\d)'),
  // "Hours", "Winter Hours", "Kitchen Hours", "Hours of Operation"
  /^(?:(?:regular|business|opening|store|shop|restaurant|kitchen|bar|tasting\s+room|tap\s*room|winter|spring|summer|fall|autumn|holiday|seasonal|new|current|our)\s+)*hours(?:\s+of\s+operation)?$/,
  // A bare room or space: "Tasting Room", "Rooftop Bar", "Patio Open"
  /^(?:the\s+)?(?:tasting\s+room|dining\s+room|tap\s*room|rooftop\s+bar|beer\s+garden|bar|patio|restaurant|cafe|kitchen|lounge)(?:\s+(?:is\s+)?(?:now\s+)?open|\s+hours)?$/,
];
// Descriptions that say the place is open, or describe the venue itself
const HOURS_DESC_RES_ = [
  // "Open for coffee, lunch…", "Open daily", "Open rooftop bar service every day"
  new RegExp('^open\\s+(?:for\\s+(?:' + MEAL_WORD_ + '|coffee|drinks|business|dine|take)|daily|every\\s*day|year[\\s-]*round|seven\\s+days|7\\s+days|' + DAY_WORD_ + '\\b|\\d|[a-z\\s]{0,30}\\bservice\\b)'),
  // "…open for lunch and dinner service daily", "Tank Patio open Friday through Sunday"
  new RegExp('\\bopen\\s+for\\s+' + MEAL_WORD_ + '\\b[^.]{0,40}\\bservice\\b'),
  new RegExp('(?<!doors\\s)\\bopen\\s+' + DAY_WORD_ + '\\s*(?:through|thru|to|-|\\u2013|\\u2014|&|and)\\s*' + DAY_WORD_ + '\\b'),
  // "Award-winning seafood restaurant with panoramic sunsets…"
  /^(?:an?\s+|the\s+|our\s+)?(?:[\w'\u2019-]+[\s,&]+){0,6}?(?:restaurant|eatery|bistro|steakhouse)\s+(?:with|featuring|serving|offering|specializing|known|overlooking|located|on\s+the)\b/,
  // "Waterfront bar overlooking Bluebill Cove"
  /^(?:an?\s+|the\s+|our\s+)?(?:[\w'\u2019-]+[\s,&]+){0,6}?(?:bar|pub|tavern|cafe|tap\s*room|tasting\s+room)\s+(?:overlooking|located|on\s+the|with\s+(?:\w+\s+)?(?:views?|sunsets?))\b/,
];

// e: { name, category, startDate, description }
function isOpeningHours_(e) {
  if (!e || isoDate_(e.startDate)) return false;
  const cat = (e.category || '').toString().trim().toLowerCase();
  if (cat && cat !== 'food/drink' && cat !== 'other') return false; // music, trivia, happy hours… are never "hours"
  const plain = function (v) { return (v || '').toString().toLowerCase().replace(/\u00e9/g, 'e').replace(/\s+/g, ' ').trim(); };
  const name = plain(cleanName_(e.name)).replace(/[.!:]+$/, '');
  const desc = plain(e.description);
  for (let i = 0; i < HOURS_NAME_RES_.length; i++) if (HOURS_NAME_RES_[i].test(name)) return true;
  for (let i = 0; i < HOURS_DESC_RES_.length; i++) if (HOURS_DESC_RES_[i].test(desc)) return true;
  return false;
}

// A general specials menu ("Daily Specials", "Weekly Food Specials") belongs
// with the happy hours, not in the daily event list.
function isSpecialsMenu_(e) {
  if (!e || isoDate_(e.startDate)) return false;
  const name = (cleanName_(e.name) || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return /^(?:(?:daily|nightly|weekly|monthly|rotating|food|drink|lunch|dinner|bar|&|and)\s+)*specials?$/.test(name);
}

// A weekly food or drink deal ("Taco Tuesday", "Wing Night", "Kids Eat Free",
// "$10 burger Mondays") is a special, not an event: it goes on the Happy Hour
// tab. Things that happen (food trucks, tastings, brunch with music) are not
// matched.
const DEAL_FOOD_ = '(?:wings?|tacos?|pasta|steak|burgers?|pizza|prime\\s+rib|ribs?|lobster|oysters?|fish\\s+fry|mussels?|sushi|nachos?|burritos?|margaritas?|martinis?|pints?|mug\\s+club|raw\\s+bar)';
const DEAL_NAME_RES_ = [
  /\b(?:specials?|deals?|bogo|kids\s+eat\s+free|half[\s-]*(?:price|priced|off)|1\/2\s*(?:price|off)|\d+\s*%\s*off)\b/,
  /\$\s?\d/,
  new RegExp('\\b' + DEAL_FOOD_ + '\\s+(?:night|' + DAY_WORD_ + ')\\b'),
  new RegExp('\\b' + DAY_WORD_ + '\\s+' + DEAL_FOOD_ + '\\b'),
];
const DEAL_DESC_RES_ = [
  /\$\s?\d/,
  /\b(?:bogo|buy\s+(?:one|two|three|\d)\b[^.]{0,40}\bfree|get\s+(?:one|1|a)\b[^.]{0,30}\bfree|half[\s-]*(?:price|priced|off)|1\/2\s*(?:price|off)|\u00bd\s*(?:price|priced|off)|\d+\s*%\s*off|kids\s+eat\s+free|free\s+(?:entr[e\u00e9]e|meal|appetizer|app|dessert|pizza)|discount(?:ed)?)\b/,
];
const NOT_A_DEAL_RE_ = /\b(?:live\s+music|band|dj|trivia|bingo|karaoke|tasting|class|workshop|contest|pop[\s-]*up|food\s+trucks?|tickets?|reservations?\s+required)\b/;

// e: { name, category, startDate, description }
function isFoodDeal_(e) {
  if (!e || isoDate_(e.startDate)) return false;
  const cat = (e.category || '').toString().trim().toLowerCase();
  if (cat && cat !== 'food/drink' && cat !== 'other') return false;
  const name = (cleanName_(e.name) || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const desc = (e.description || '').toString().toLowerCase().replace(/\s+/g, ' ').trim();
  if (NOT_A_DEAL_RE_.test(name + ' ' + desc)) return false;
  for (let i = 0; i < DEAL_NAME_RES_.length; i++) if (DEAL_NAME_RES_[i].test(name)) return true;
  if (cat === 'other') return false; // a price in the description of an "Other" entry is usually an entry fee
  for (let i = 0; i < DEAL_DESC_RES_.length; i++) if (DEAL_DESC_RES_[i].test(desc)) return true;
  return false;
}

// Applied to everything Claude returns, before it is counted or saved.
// ── Not events: placeholders ───────────────────────────────────────────────
// "Trivia Nights — Recurring (frequency not specified)", "Specials being
// updated", "See venue for current schedule": the page mentions something but
// gives no day, so there is nothing a reader can act on. Only undated entries
// whose rule names no weekday are checked.
const PLACEHOLDER_RE_ = new RegExp(
  '\\bnot specified\\b|\\bschedule (?:varies|available|not|tbd)\\b|\\bbeing updated\\b|' +
  '\\bsee (?:the |our |their )?(?:venue|website|facebook|instagram)\\b|' +
  '\\b(?:check|visit|call) (?:the |our |their )?(?:venue|website|facebook|instagram)\\b|' +
  '\\b(?:tbd|tba|to be announced|to be determined)\\b', 'i');

function isPlaceholder_(e) {
  if (!e || isoDate_(e.startDate)) return false;
  const rule = (e.recurrenceRule || '').toString();
  if (parseDays_(rule).length > 0) return false;
  return PLACEHOLDER_RE_.test(rule);
}

function dropNonEvents_(events) {
  return (events || []).filter(function (e) {
    if (!e || !e.name || isJunkName_(e.name)) return false;
    if (isOpeningHours_(e)) { Logger.log('  skipped (opening hours, not an event): ' + e.name); return false; }
    if (isPlaceholder_(e)) { Logger.log('  skipped (no day or schedule given): ' + e.name); return false; }
    if ((isSpecialsMenu_(e) || isFoodDeal_(e)) && (e.category || '') !== 'Happy Hour') e.category = 'Happy Hour';
    return true;
  });
}

function nameTokens_(name) {
  const all = norm_(cleanName_(name)).split(' ').filter(Boolean);
  const kept = all.filter(function (t) { return !STOP_WORDS_[t]; });
  return kept.length > 0 ? kept : all;
}

// a, b: { name, startTime, category }
function namesMatch_(a, b) {
  const ta = nameTokens_(a.name), tb = nameTokens_(b.name);
  const sa = {}, sb = {};
  ta.forEach(function (t) { sa[t] = true; });
  tb.forEach(function (t) { sb[t] = true; });
  const ka = Object.keys(sa), kb = Object.keys(sb);
  const small = ka.length <= kb.length ? ka : kb;
  const bigSet = ka.length <= kb.length ? sb : sa;
  const bigLen = Math.max(ka.length, kb.length);
  if (small.length === 0) return false;
  const shared = small.filter(function (t) { return bigSet[t]; }).length;
  if (shared === small.length) {
    if (small.length >= 2 || small.length === bigLen) return true;
    const ca = normTime_(a.startTime), cb = normTime_(b.startTime);
    return (!!ca && ca === cb) || norm_(a.category) === norm_(b.category);
  }
  return shared / (ka.length + kb.length - shared) >= 0.5;
}

function normVenue_(v) {
  return norm_(v).replace(/\b(and|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
function venuesMatch_(a, b) {
  const va = normVenue_(a), vb = normVenue_(b);
  if (!va || !vb) return va === vb;
  return va === vb || va.indexOf(vb + ' ') === 0 || vb.indexOf(va + ' ') === 0;
}

// ── One spelling per venue ─────────────────────────────────────────────────
// Each scan can word a venue slightly differently ("Walt & Whitman Brewing" /
// "Walt and Whitman Brewing Company"), which splits its listings in two on the
// site. A new row therefore reuses the spelling already stored for that venue.
const SHARED_HOST_RE_ = /(facebook|instagram|google|eventbrite|bandsintown|ticketmaster|linktr)\./i;

function sourceHost_(url) {
  const m = /^https?:\/\/(?:www\.)?([^\/?#\s]+)/i.exec((url || '').toString().trim());
  return m && !SHARED_HOST_RE_.test(m[1] + '.') ? m[1].toLowerCase() : '';
}
function venueKey_(v) {
  return normVenue_((v || '').toString().replace(/&/g, ' and '))
    .replace(/\b(company|co|inc|llc)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
// A venue's own first word ("benjamins"), unless it is too short or just a town.
function venueLead_(key) {
  const w = (key || '').split(' ')[0] || '';
  return w.length >= 4 && !hubFromTown_(w) ? w : '';
}
function venueEntry_(venue, src) {
  const v = (venue || '').toString().trim();
  return { venue: v, key: venueKey_(v), host: sourceHost_(src) };
}

// `known` is a list of venueEntry_() for the rows already stored. Returns the
// spelling to use for `venue`: the most common stored spelling of the same
// place, or `venue` itself when the place is new.
function pickVenueSpelling_(venue, src, known) {
  const mine = venueEntry_(venue, src);
  if (!mine.key) return mine.venue;

  const sameHost = known.filter(function (k) { return k.key && mine.host && k.host === mine.host; });
  // A venue's own website: every name stored from it starts with the same word
  const lead = venueLead_(mine.key);
  const ownSite = !!lead && sameHost.length > 0 &&
    sameHost.every(function (k) { return venueLead_(k.key) === lead; });

  const tally = {}, order = [];
  known.forEach(function (k) {
    if (!k.key) return;
    const same = k.key === mine.key ||
      (mine.host && k.host === mine.host &&
        (ownSite || k.key.indexOf(mine.key + ' ') === 0 || mine.key.indexOf(k.key + ' ') === 0));
    if (!same) return;
    if (!(k.venue in tally)) { tally[k.venue] = 0; order.push(k.venue); }
    tally[k.venue]++;
  });
  let best = mine.venue, bestN = 0;
  order.forEach(function (v) { if (tally[v] > bestN) { best = v; bestN = tally[v]; } });
  return best;
}

function timesCompatible_(a, b) {
  const ta = normTime_(a), tb = normTime_(b);
  return !ta || !tb || ta === tb;
}

// ═══════════════════════════════════════════════════════════════════════════
// WRITE EVENTS
// ═══════════════════════════════════════════════════════════════════════════

// Dedup key: date + normalized name + normalized venue (punctuation, day
// prefixes and time-format differences are ignored so near-duplicates collapse).
function eventKey(venue, name, date) {
  const d = isoDate_(date) || (date instanceof Date ? '' : (date || '').toString().trim());
  return d + '|' + norm_(cleanName_(name)) + '|' + norm_(venue);
}

// What's already in the sheet: exact keys, plus the undated (weekly / ongoing)
// rows with their row numbers so a re-scan can confirm them in place.
function buildExistingIndex(approvedSheet) {
  const keys = new Set();
  const undated = [];
  const venues = [];
  const vals = approvedSheet.getDataRange().getDisplayValues();
  for (let i = 1; i < vals.length; i++) {
    const name = (vals[i][0] || '').toString().trim();
    if (!name) continue;
    venues.push(venueEntry_(vals[i][1], vals[i][10]));
    const date = isoDate_(vals[i][4]);
    keys.add(eventKey(vals[i][1], name, date));
    if (!date) {
      undated.push({
        row: i + 1, name: name, venue: vals[i][1], category: vals[i][3],
        startTime: vals[i][5], endTime: vals[i][6], rule: vals[i][8],
      });
    }
  }
  return { keys: keys, undated: undated, venues: venues };
}

const WEEKDAY_MAP = {
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3, thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5, saturday: 6, sat: 6,
};

// A weekday NAME (not a word that merely contains one) → 0–6, else null.
function parseWeekday(value) {
  if (!value) return null;
  const k = String(value).toLowerCase().trim().replace(/s$/, '');
  if (k in WEEKDAY_MAP) return WEEKDAY_MAP[k];
  const days = parseDays_(value);
  return days.length ? days[0] : null;
}

// Weekly events are stored ONCE: no start date, and a rule that names the
// day(s) — "Every Tuesday at 7 PM". The website works out the actual dates.
// (Older versions wrote one row per week, which is what bloated the sheet.)
function normalizeRecurring(events) {
  const today = todayIso_();
  return events.map(function (e) {
    if (!e || !e.isRecurring) return e;
    const copy = {};
    for (const k in e) copy[k] = e[k];

    // Happy hours: always one undated row per venue (own tab on the site)
    if ((copy.category || '').toString().toLowerCase().trim() === 'happy hour') {
      copy.startDate = '';
      return copy;
    }

    let rule = (copy.recurrenceRule || '').toString().trim();
    if (parseDays_(rule).length === 0) {
      const wd = parseWeekday(copy.weekday);
      if (wd !== null) rule = 'Every ' + DAY_NAMES[wd] + (rule ? ' (' + rule + ')' : '');
    }
    if (parseDays_(rule).length === 0) return copy; // no weekday known → leave as given

    // "Starts in the future" must survive losing the start date
    const start = isoDate_(copy.startDate);
    if (start && start > addDays_(today, 7) && !ruleWindow_(rule, today)) {
      const p = start.split('-').map(Number);
      const month = ['January','February','March','April','May','June','July','August','September','October','November','December'][p[1] - 1];
      rule += ' starting ' + month + ' ' + p[2] + ', ' + p[0];
    }
    copy.recurrenceRule = rule;
    copy.startDate = '';
    return copy;
  });
}

// Kept so anything still calling the old name gets the new behaviour.
function expandRecurringEvents(events) { return normalizeRecurring(events); }

// Is this weekly/ongoing event already stored? Returns the stored entry.
function findStoredWeekly_(undated, e, name) {
  const mine = { name: name, startTime: e.startTime, category: e.category };
  const exact = norm_(name);
  for (let i = 0; i < undated.length; i++) {
    const c = undated[i];
    if (!venuesMatch_(c.venue, e.venue)) continue;
    if (norm_(cleanName_(c.name)) === exact) return c;
    if (timesCompatible_(c.startTime, e.startTime) && namesMatch_(c, mine)) return c;
  }
  // Same venue, same days, same name once filler words are dropped, but a
  // different time → the venue moved it ("Trivia" 6 PM → "Trivia Night" 6:30).
  const days = parseDays_(e.recurrenceRule).join(',');
  const words = nameTokens_(name).slice().sort().join(' ');
  if (days && words) {
    for (let i = 0; i < undated.length; i++) {
      const c = undated[i];
      if (!venuesMatch_(c.venue, e.venue)) continue;
      if (parseDays_(c.rule).join(',') !== days) continue;
      if (nameTokens_(c.name).slice().sort().join(' ') === words) return c;
    }
  }
  return null;
}

// Adds new events; for weekly events already stored, confirms them instead
// (fresh "Last verified" date, and the time/rule if the venue changed them).
// Returns { added, confirmed }.
function writeEvents(approvedSheet, events, sourceUrl, submittedBy, index, location, townHint, latestDate) {
  const today       = todayIso_();
  const cutoff      = addDays_(today, -1);
  const townDefault = (townHint || location || DEFAULT_TOWN).toString().trim();
  const confirmRows = {};
  let added = 0;

  if (!index.venues) index.venues = [];

  for (const given of events) {
    if (!given || !given.name) continue;
    // Same venue as before → same spelling as before
    const e = Object.assign({}, given, { venue: pickVenueSpelling_(given.venue, sourceUrl, index.venues) });
    const name = cleanName_(e.name);
    if (isJunkName_(e.name) || isJunkName_(name) || isOpeningHours_(e) || isPlaceholder_(e)) continue;
    const startDate = isoDate_(e.startDate);
    // Require a date OR a recurring flag (undated recurring → weekly / ongoing)
    if (!startDate && !e.isRecurring) continue;
    if (startDate && startDate < cutoff) continue;
    if (startDate && latestDate && startDate > latestDate) continue; // beyond the look-ahead window

    const startTime = normTime_(e.startTime);
    const endTime   = normTime_(e.endTime);
    const rule      = (e.recurrenceRule || '').toString().trim();

    if (!startDate) {
      const stored = findStoredWeekly_(index.undated, e, name);
      if (stored) {
        if (stored.row) {
          confirmRows[stored.row] = true;
          const timeChanged = startTime && startTime !== normTime_(stored.startTime);
          const ruleChanged = parseDays_(rule).length > 0 && rule.toLowerCase() !== (stored.rule || '').toString().trim().toLowerCase();
          if (timeChanged || ruleChanged) {
            const newTime = startTime || normTime_(stored.startTime);
            const newEnd  = startTime ? endTime : normTime_(stored.endTime);
            const newRule = parseDays_(rule).length > 0 ? rule : (stored.rule || '');
            approvedSheet.getRange(stored.row, 6, 1, 4).setValues([[newTime, newEnd, 'Yes', newRule]]);
            stored.startTime = newTime; stored.endTime = newEnd; stored.rule = newRule;
          }
        }
        continue;
      }
    }

    const key = eventKey(e.venue, name, startDate);
    if (index.keys.has(key)) continue;
    index.keys.add(key);

    const town = (e.town || townDefault).toString().trim();
    const hub  = hubByName_(location) || (location || '').toString().trim() ||
                 hubFromTown_(town) || hubFromDomain_(sourceUrl) || hubFromTown_(townDefault) || DEFAULT_HUB;

    approvedSheet.appendRow([
      name,
      (e.venue           || '').toString().trim(),
      town,
      (e.category        || 'Other').toString().trim(),
      startDate,
      startTime,
      endTime,
      e.isRecurring      ? 'Yes' : 'No',
      rule,
      (e.description     || '').toString().trim(),
      sourceUrl,
      today,
      '',
      (e.cost            || '').toString().trim(),
      e.ageFriendly === true ? 'Yes' : e.ageFriendly === false ? 'No' : '',
      e.outdoor     === true ? 'Yes' : e.outdoor     === false ? 'No' : '',
      '',
      (submittedBy       || '').toString().trim(),
      hub,
    ]);
    index.venues.push(venueEntry_(e.venue, sourceUrl));
    if (!startDate) {
      index.undated.push({ row: 0, name: name, venue: e.venue, category: e.category, startTime: startTime, endTime: endTime, rule: rule });
    }
    added++;
  }

  // Stamp "Last verified" (column L) on every weekly row the source still lists
  const rows = Object.keys(confirmRows);
  if (rows.length) approvedSheet.getRangeList(rows.map(function (r) { return 'L' + r; })).setValue(today);
  return { added: added, confirmed: rows.length };
}

// ═══════════════════════════════════════════════════════════════════════════
// STUCK-ROW DETECTION
// ═══════════════════════════════════════════════════════════════════════════

function processingStatus() { return 'processing|' + Date.now(); }

function isStuckProcessing(status) {
  if (!status.startsWith('processing')) return false;
  const parts = status.split('|');
  if (parts.length < 2) return true;
  const ts = parseInt(parts[1], 10);
  return isNaN(ts) || (Date.now() - ts > STALE_PROCESSING_MS);
}

// ═══════════════════════════════════════════════════════════════════════════
// MAIN PROCESSING LOOP
// ═══════════════════════════════════════════════════════════════════════════

// After this many re-scans in a row that find NOTHING on the page, a URL source
// goes dormant ('no') and is skipped to save Claude credits.
const RESCAN_MAX_MISSES = 3;
// Sources that only list weekly events are re-read about once a month.
const MONTHLY_RESCAN_DAYS = 28;

// Decide a source's re-scan policy after processing it:
//  - image / notes-only (no URL)      → 'no'      (static content; nothing new ever)
//  - URL with dated one-off events    → 'yes'     (re-read every week — the lineup changes)
//  - URL with only weekly events      → 'monthly' (re-read every ~4 weeks — it rarely changes)
//  - URL that came up empty           → 'yes:N'   (retry weekly; dormant after N misses)
// A re-scan that finds the same events again is a success, not a miss.
function nextRescanPolicy(prev, url, wasRecheck, found, oneOffs) {
  if (!url) return 'no';
  if (found === 0) {
    if (!wasRecheck) return 'yes';
    const misses = (parseInt((prev || '').toString().split(':')[1], 10) || 0) + 1;
    return misses >= RESCAN_MAX_MISSES ? 'no' : ('yes:' + misses);
  }
  return oneOffs > 0 ? 'yes' : 'monthly';
}

// The date at the end of a 'done — … 2026-12-22' status ('' if none).
function lastScanDate_(status) {
  const m = (status || '').toString().match(/(\d{4}-\d{2}-\d{2})\s*$/);
  return m ? m[1] : '';
}

// ── Working through a long queue ───────────────────────────────────────────
// One run may only last ~6 minutes, so a big re-scan is done as a chain of
// runs: each one stops at 5 minutes and books the next. The cap keeps a
// runaway chain from eating the daily Apps Script allowance.
const QUEUE_CHAIN_PROP = 'QUEUE_CHAIN';
const QUEUE_CHAIN_MAX  = 12;

function resetQueueChain_() {
  PropertiesService.getScriptProperties().setProperty(QUEUE_CHAIN_PROP, '0');
}

function scheduleContinue_(delayMs) {
  try {
    const queued = ScriptApp.getProjectTriggers()
      .some(function (t) { return t.getHandlerFunction() === 'continueQueue'; });
    if (queued) return;
    ScriptApp.newTrigger('continueQueue').timeBased().after(delayMs || 30 * 1000).create();
  } catch (err) {
    Logger.log('Could not book the next run (' + err + ') — the rest waits for the next trigger.');
  }
}

// Fired by the one-off trigger that scheduleContinue_ books.
function continueQueue() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'continueQueue') ScriptApp.deleteTrigger(t);
  });
  const props = PropertiesService.getScriptProperties();
  const n = (parseInt(props.getProperty(QUEUE_CHAIN_PROP), 10) || 0) + 1;
  if (n > QUEUE_CHAIN_MAX) {
    Logger.log('Queue chain stopped after ' + QUEUE_CHAIN_MAX + ' runs — the rest waits for the next weekly run.');
    return;
  }
  props.setProperty(QUEUE_CHAIN_PROP, String(n));
  // Rows that errored are not retried inside a chain (they would be retried
  // on every link); they get another go on the next ordinary run.
  processNewSubmissions({ skipErrors: true });
}

function processNewSubmissions(opts) {
  opts = opts || {};
  // One run at a time: two overlapping runs would write duplicates.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    Logger.log('Another run is in progress — trying again in 2 minutes.');
    scheduleContinue_(2 * 60 * 1000);
    return;
  }
  try {
    processNewSubmissionsLocked_(opts);
  } finally {
    lock.releaseLock();
  }
}

function processNewSubmissionsLocked_(opts) {
  const ss            = SpreadsheetApp.getActiveSpreadsheet();
  const rawSheet      = getRawSheet(ss);
  ensureRawColumn(rawSheet, 'Location'); // so manual URL pastes can be hub-tagged too
  ensureRawColumn(rawSheet, 'Town');     // optional: override the default town for extraction
  ensureRawColumn(rawSheet, 'Rescan');   // per-source re-scan policy (yes / monthly / yes:N / no)
  const approvedSheet = getOrCreateApprovedSheet(ss);
  const processedCol  = getOrAddProcessedCol(rawSheet);

  const data = rawSheet.getDataRange().getValues();
  if (data.length < 2) { Logger.log('No submissions yet.'); return; }

  const headers       = data[0];
  const urlCol        = findCol(headers, 'url', 'link');
  const notesCol      = findCol(headers, 'notes');
  const imageCol      = findCol(headers, 'upload image', 'image instead', 'image', 'photo', 'picture', 'file upload');
  const submittedByCol = findCol(headers, 'submitted by', 'your name', 'submitter', 'name');
  const locationCol    = findCol(headers, 'location', 'hub', 'area');
  const townCol        = findCol(headers, 'town');
  const rescanCol      = findCol(headers, 'rescan');

  Logger.log('Columns — url:' + urlCol + ' notes:' + notesCol + ' image:' + imageCol +
    ' submittedBy:' + submittedByCol + ' location:' + locationCol);

  const index = buildExistingIndex(approvedSheet);
  const today = todayIso_();
  let totalAdded = 0, totalConfirmed = 0;

  // Build the work list. New submissions / errors / stuck-processing rows go
  // BEFORE 'recheck' rows, so a fresh submission is never starved behind the
  // weekly re-scan backlog (and reaches Claude before any timeout).
  const work = [];
  for (let r = 1; r < data.length; r++) {
    const u  = urlCol   !== -1 ? (data[r][urlCol]   || '').toString().trim() : '';
    const n  = notesCol !== -1 ? (data[r][notesCol] || '').toString().trim() : '';
    const im = imageCol !== -1 ? (data[r][imageCol] || '').toString().trim() : '';
    if (!u && !n && !im) continue;
    const st = (data[r][processedCol - 1] || '').toString().trim();
    if (st.startsWith('done')) continue;
    if (st.startsWith('held')) continue; // flood-guard rows wait for releaseHeld()
    if (st.startsWith('processing') && !isStuckProcessing(st)) continue;
    if (opts.skipErrors && st.startsWith('error')) continue;
    work.push({ row: r, isRecheck: st.startsWith('recheck') });
  }
  work.sort(function (a, b) { return (a.isRecheck ? 1 : 0) - (b.isRecheck ? 1 : 0); });

  // Stop cleanly before Apps Script's ~6-minute hard limit — a hard kill leaves a
  // row stuck on 'processing'. Anything left over runs in the next link of the chain.
  const startTime  = Date.now();
  const MAX_RUN_MS = 5 * 60 * 1000;
  let leftOver = 0;

  for (let w = 0; w < work.length; w++) {
    if (Date.now() - startTime > MAX_RUN_MS) {
      leftOver = work.length - w;
      Logger.log('Time budget reached — ' + leftOver + ' row(s) left; booking the next run.');
      break;
    }
    const row         = work[w].row;
    const url         = urlCol         !== -1 ? (data[row][urlCol]         || '').toString().trim() : '';
    const notes       = notesCol       !== -1 ? (data[row][notesCol]       || '').toString().trim() : '';
    const imageValue  = imageCol       !== -1 ? (data[row][imageCol]       || '').toString().trim() : '';
    const submittedBy = submittedByCol !== -1 ? (data[row][submittedByCol] || '').toString().trim() : '';
    const location    = locationCol    !== -1 ? (data[row][locationCol]    || '').toString().trim() : '';
    const town        = townCol        !== -1 ? (data[row][townCol]        || '').toString().trim() : '';
    const townHint    = town || location || DEFAULT_TOWN;
    const status      = (data[row][processedCol - 1] || '').toString().trim();
    const prevRescan  = rescanCol !== -1 ? (data[row][rescanCol] || '').toString().trim() : '';
    const wasRecheck  = status.startsWith('recheck');

    const sources = [url && 'URL', notes && 'notes', imageValue && 'image'].filter(Boolean).join('+');
    Logger.log('[Row ' + (row + 1) + '] Processing (' + sources + ')'
      + (submittedBy ? ' by ' + submittedBy : ''));

    rawSheet.getRange(row + 1, processedCol).setValue(processingStatus());
    SpreadsheetApp.flush();

    try {
      let allEvents = [];

      // 1. URL → fetch and extract
      if (url) {
        const pageText = fetchPageText(url);
        if (pageText) {
          const got = callClaude(pageText, url, townHint);
          const ev  = dropMadeUpDates_(got, pageText, today);
          Logger.log('  URL → ' + ev.length + ' events' + (got.length !== ev.length ? ' (' + (got.length - ev.length) + ' dropped: dates not on the page)' : ''));
          allEvents = allEvents.concat(ev);
        } else {
          Logger.log('  URL fetch failed: ' + url);
        }
      }

      // 2. Notes → extract if it looks like a schedule
      if (notes && looksLikeEventSchedule(notes)) {
        Utilities.sleep(1000);
        const ev = dropMadeUpDates_(callClaudeWithNotes(notes, url || 'Pasted schedule', townHint), notes, today);
        Logger.log('  Notes → ' + ev.length + ' events');
        allEvents = allEvents.concat(ev);
      }

      // 3. Image → Claude Vision
      if (imageValue) {
        // Form may produce a comma-separated list of Drive URLs
        const driveUrls = imageValue.split(',').map(v => v.trim()).filter(v => isDriveUrl(v));
        for (const driveUrl of driveUrls) {
          const fileId = extractDriveFileId(driveUrl);
          if (!fileId) { Logger.log('  Could not extract Drive ID from: ' + driveUrl); continue; }
          const img = fetchDriveImageAsBase64(fileId);
          if (!img) continue;
          Utilities.sleep(1000);
          const ev = callClaudeWithImage(img.base64, img.mimeType, url || 'Uploaded image', townHint);
          Logger.log('  Image → ' + ev.length + ' events');
          allEvents = allEvents.concat(ev);
        }
      }

      // Members-only leftovers and opening hours don't count as events
      allEvents = dropNonEvents_(allEvents);

      if (allEvents.length === 0) {
        const noInput = !url && !imageValue;
        rawSheet.getRange(row + 1, processedCol).setValue(
          (noInput ? 'done — 0 events (notes only, no extractable dates) ' : 'done — 0 events found ') + today
        );
        if (rescanCol !== -1) rawSheet.getRange(row + 1, rescanCol + 1).setValue(nextRescanPolicy(prevRescan, url, wasRecheck, 0, 0));
        continue;
      }

      // Weekly events are stored once (undated); one-offs keep their date
      const prepared = normalizeRecurring(allEvents);
      const oneOffs  = prepared.filter(function (e) { return isoDate_(e.startDate) >= today; }).length;

      // A re-scan only looks MONTHS_AHEAD months out; anything later is a guess
      const latest = wasRecheck ? addDays_(today, MONTHS_AHEAD * 31 + 14) : '';
      const res = writeEvents(approvedSheet, prepared, url || imageValue || 'manual', submittedBy, index, location, townHint, latest);
      totalAdded += res.added;
      totalConfirmed += res.confirmed;
      Logger.log('  → ' + res.added + ' added, ' + res.confirmed + ' still running');
      rawSheet.getRange(row + 1, processedCol).setValue(
        'done — ' + res.added + ' events added' + (res.confirmed ? ', ' + res.confirmed + ' confirmed' : '') + ' ' + today);
      if (rescanCol !== -1) rawSheet.getRange(row + 1, rescanCol + 1).setValue(nextRescanPolicy(prevRescan, url, wasRecheck, allEvents.length, oneOffs));
    } catch (err) {
      Logger.log('  → Error: ' + err.message);
      rawSheet.getRange(row + 1, processedCol).setValue('error: ' + err.message.substring(0, 120));
    }

    if (w < work.length - 1) Utilities.sleep(2000);
  }

  Logger.log('Finished. New events added: ' + totalAdded + ', weekly events confirmed: ' + totalConfirmed);
  if (leftOver > 0) scheduleContinue_(30 * 1000);
}

// ═══════════════════════════════════════════════════════════════════════════
// WEEKLY RE-SCAN
// ═══════════════════════════════════════════════════════════════════════════

function weeklyRecheck() {
  const ss   = SpreadsheetApp.getActiveSpreadsheet();
  const lock = LockService.getScriptLock();
  lock.waitLock(60 * 1000);
  try {
    const rawSheet     = getRawSheet(ss);
    ensureRawColumn(rawSheet, 'Rescan');
    const processedCol = getOrAddProcessedCol(rawSheet);
    const data         = rawSheet.getDataRange().getValues();
    const rescanCol    = findCol(data[0], 'rescan');
    const today        = todayIso_();

    let queued = 0, skipped = 0, notDue = 0;
    for (let row = 1; row < data.length; row++) {
      const status = (data[row][processedCol - 1] || '').toString().trim();
      if (!status.startsWith('done')) continue;
      const rescan = rescanCol !== -1 ? (data[row][rescanCol] || '').toString().trim().toLowerCase() : '';
      const policy = rescan.split(':')[0];
      if (policy === 'no') { skipped++; continue; } // static/dormant source → skip to save credits
      if (policy === 'monthly') {
        const last = lastScanDate_(status);
        if (last && daysBetween_(last, today) < MONTHLY_RESCAN_DAYS) { notDue++; continue; }
      }
      rawSheet.getRange(row + 1, processedCol).setValue('recheck');
      queued++;
    }
    Logger.log('Weekly recheck: ' + queued + ' queued, ' + notDue + ' monthly sources not due yet, ' +
      skipped + ' skipped (static/dormant).');

    // Housekeeping: drop events that are over, and weekly rows nobody has confirmed in months
    const approvedSheet = ss.getSheetByName(APPROVED_SHEET_NAME);
    if (approvedSheet) {
      const all = approvedSheet.getDataRange().getDisplayValues();
      if (all.length > 1) {
        const res = tidyRows_(all[0], all.slice(1), today, { collapse: false });
        rewriteApproved_(approvedSheet, res.rows);
        Logger.log('Housekeeping: ' + res.stats.before + ' → ' + res.stats.after + ' rows (' + res.stats.over +
          ' finished, ' + res.stats.stale + ' stale, ' + res.stats.duplicates + ' duplicates, ' + res.stats.junk + ' junk).');
      }
    }
  } finally {
    lock.releaseLock();
  }

  resetQueueChain_();
  processNewSubmissions();
}

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER SETUP
// ═══════════════════════════════════════════════════════════════════════════

function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ScriptApp.newTrigger('onFormSubmitHandler').forSpreadsheet(ss).onFormSubmit().create();
  ScriptApp.newTrigger('weeklyRecheck').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY)
    .atHour(6).inTimezone('America/New_York').create();
  ScriptApp.newTrigger('sendWeeklyEmails').timeBased().onWeekDay(ScriptApp.WeekDay.WEDNESDAY)
    .atHour(8).inTimezone('America/New_York').create();
  Logger.log('✓ Triggers set: onFormSubmit + Sunday 6 AM recheck + Wednesday 8 AM email');
}

function onFormSubmitHandler(e) {
  Utilities.sleep(2000);
  resetQueueChain_();
  processNewSubmissions();
}

// Kick off extraction ~8 seconds after a web-app submit, so doPost can return
// instantly. De-duped: if a run is already queued, the new row just rides along
// with it — a burst of submissions won't pile up triggers.
function scheduleBackgroundProcessing() {
  try {
    const queued = ScriptApp.getProjectTriggers()
      .some(t => t.getHandlerFunction() === 'processQueuedSubmissions');
    if (queued) return;
    ScriptApp.newTrigger('processQueuedSubmissions').timeBased().after(8 * 1000).create();
  } catch (err) {
    // If a trigger can't be created (e.g. trigger quota), fall back to inline
    // processing so the submission is still handled — slower, but never dropped.
    Logger.log('scheduleBackgroundProcessing failed, processing inline: ' + err);
    try { processNewSubmissions(); } catch (e2) { Logger.log('inline fallback failed: ' + e2); }
  }
}

// Fired by the one-off background trigger. Deletes spent one-off triggers (this
// one included — it has already fired) so they never accumulate, then processes.
function processQueuedSubmissions() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'processQueuedSubmissions') ScriptApp.deleteTrigger(t);
  });
  resetQueueChain_();
  processNewSubmissions();
}

// Sliding-window counter in the script cache (used by the flood guards).
function bumpCounter(key, ttlSec) {
  const cache = CacheService.getScriptCache();
  const n = parseInt(cache.get(key) || '0', 10) + 1;
  cache.put(key, String(n), ttlSec);
  return n;
}

// ═══════════════════════════════════════════════════════════════════════════
// WEB APP ENDPOINT  (native submit form on hansonsguide.com posts here)
// ═══════════════════════════════════════════════════════════════════════════
//
// Deploy: Apps Script editor → Deploy → New deployment → type "Web app"
//   - Execute as: Me
//   - Who has access: Anyone
//   Copy the /exec URL → set NEXT_PUBLIC_SUBMIT_ENDPOINT in Vercel + .env.local
//
// Re-deploy (Deploy → Manage deployments → edit → Version: New) after any change.

function doGet(e) {
  const p = (e && e.parameter) ? e.parameter : {};
  if (p.unsub) return handleUnsub(p.unsub, p.town || '');
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, service: "What's Going On endpoint" }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    const p = (e && e.parameter) ? e.parameter : {};

    // Honeypot: a hidden field real visitors never see. If a bot filled it,
    // accept silently (no hint it was caught) and store nothing.
    if ((p.topic || '').toString().trim()) return jsonOut({ ok: true });

    if ((p.kind || '') === 'subscribe') return handleSubscribe(p);

    // Cap sizes so a hostile payload can't inflate Claude cost or the sheet.
    const url      = (p.url      || '').toString().trim().substring(0, 1000);
    const notes    = (p.notes    || '').toString().trim().substring(0, 8000);
    const name     = (p.name     || '').toString().trim().substring(0, 100);
    const location = (p.location || '').toString().trim().substring(0, 40);

    if (!url && !notes && !p.imageData) {
      return jsonOut({ ok: false, error: 'Empty submission' });
    }
    if (p.imageData && p.imageData.length > 15000000) {
      return jsonOut({ ok: false, error: 'Image too large' });
    }

    // Optional photo (base64 from the browser) → saved to Drive
    let imageUrl = '';
    if (p.imageData) {
      imageUrl = saveBase64ToDrive(p.imageData, p.imageName || 'submission.jpg', p.imageType || 'image/jpeg');
    }

    const ss       = SpreadsheetApp.getActiveSpreadsheet();
    const rawSheet  = getRawSheet(ss);
    ensureRawColumn(rawSheet, 'Location'); // make sure the raw sheet can hold the hub
    const headers   = rawSheet.getRange(1, 1, 1, Math.max(rawSheet.getLastColumn(), 1)).getValues()[0];

    // Place values into the matching form columns (by header name)
    const row     = new Array(headers.length).fill('');
    const tsCol   = findCol(headers, 'timestamp');
    const urlCol  = findCol(headers, 'url', 'link');
    const noteCol = findCol(headers, 'notes');
    const imgCol  = findCol(headers, 'upload image', 'image instead', 'image', 'photo', 'picture', 'file upload');
    const nameCol = findCol(headers, 'submitted by', 'your name', 'submitter', 'name');
    const locCol  = findCol(headers, 'location', 'hub', 'area');

    if (tsCol   !== -1) row[tsCol]   = new Date();
    if (urlCol  !== -1) row[urlCol]  = url;
    if (noteCol !== -1) row[noteCol] = notes;
    if (imgCol  !== -1 && imageUrl) row[imgCol] = imageUrl;
    if (nameCol !== -1) row[nameCol] = name;
    if (locCol  !== -1) row[locCol]  = location;

    rawSheet.appendRow(row);
    SpreadsheetApp.flush();

    // Flood guard: legit traffic is a handful of submissions a day. Past 8 in
    // 10 minutes, keep saving rows (nothing is lost) but hold them out of the
    // Claude pipeline — run releaseHeld() to review + process them after.
    if (bumpCounter('wg_submits', 600) > 8) {
      const pc = getOrAddProcessedCol(rawSheet);
      rawSheet.getRange(rawSheet.getLastRow(), pc).setValue('held — flood guard (run releaseHeld)');
      return jsonOut({ ok: true });
    }

    // The row is now durably saved, so a refresh / closed tab can't lose it.
    // Hand the slow part (page fetch + Claude) to a background trigger and return
    // immediately, so the submitter never waits on extraction.
    scheduleBackgroundProcessing();

    return jsonOut({ ok: true });
  } catch (err) {
    Logger.log('doPost error: ' + err);
    return jsonOut({ ok: false, error: String(err) });
  }
}

function ensureRawColumn(sheet, header) {
  const headers = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getValues()[0];
  const idx = headers.findIndex(h => h.toString().trim().toLowerCase() === header.toLowerCase());
  if (idx !== -1) return idx + 1;
  const col = sheet.getLastColumn() + 1;
  sheet.getRange(1, col).setValue(header).setFontWeight('bold');
  return col;
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function saveBase64ToDrive(dataUrlOrBase64, name, mimeType) {
  // Accept either a data URL ("data:image/jpeg;base64,...") or raw base64
  let raw = dataUrlOrBase64;
  const comma = dataUrlOrBase64.indexOf(',');
  if (comma !== -1 && dataUrlOrBase64.substring(0, comma).indexOf('base64') !== -1) {
    raw = dataUrlOrBase64.substring(comma + 1);
  }
  const blob = Utilities.newBlob(Utilities.base64Decode(raw), mimeType, name);
  return getSubmitFolder().createFile(blob).getUrl();
}

function getSubmitFolder() {
  const FOLDER = "What's Going On Submissions";
  const it = DriveApp.getFoldersByName(FOLDER);
  return it.hasNext() ? it.next() : DriveApp.createFolder(FOLDER);
}

// ═══════════════════════════════════════════════════════════════════════════
// EMAIL SUBSCRIPTIONS  (weekly digest via Resend, Wednesday 8 AM)
// ═══════════════════════════════════════════════════════════════════════════
//
// Setup (one-time):
//   1. Verify your domain in Resend (resend.com) and create an API key
//   2. Script Properties → add:
//        RESEND_API_KEY = re_...
//        RESEND_FROM    = What's Going On <events@hansonsguide.com>   (a from-address on your verified domain)
//        WEB_APP_URL    = your /exec URL   (optional; used for unsubscribe links)
//   3. Run setupTriggers once to schedule the Wednesday 8 AM send
//   4. Run sendWeeklyTest to preview (emails just you)

const SUBSCRIBERS_SHEET = 'Subscribers';

function getOrCreateSubscribersSheet(ss) {
  let sheet = ss.getSheetByName(SUBSCRIBERS_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(SUBSCRIBERS_SHEET);
    sheet.getRange(1, 1, 1, 4).setValues([['Email', 'Town', 'Status', 'Subscribed']]).setFontWeight('bold');
  }
  return sheet;
}

// Hub names the site actually runs — keep in sync with lib/locations.ts.
// Unknown towns in a subscribe request are dropped (bots probe with junk).
const KNOWN_HUBS = ['Bristol', 'Sagamore Beach', 'Somerville', 'Saratoga'];

// Subscribe (called from the site's subscribe form via doPost kind=subscribe)
function handleSubscribe(p) {
  const email = (p.email || '').toString().trim().toLowerCase().substring(0, 200);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return jsonOut({ ok: false, error: 'invalid email' });

  // Accept multiple towns ("towns" comma-separated, or single "town"),
  // but only hubs we actually run — mapped onto their canonical names.
  const canonical = {};
  KNOWN_HUBS.forEach(h => { canonical[h.toLowerCase()] = h; });
  const raw = (p.towns || p.town || 'Bristol').toString().substring(0, 200);
  let towns = raw.split(',').map(t => canonical[t.trim().toLowerCase()]).filter(Boolean);
  towns = towns.filter((t, i) => towns.indexOf(t) === i); // dedupe
  if (!towns.length) towns.push('Bristol');

  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getOrCreateSubscribersSheet(ss);
  const data  = sheet.getDataRange().getValues();

  // Track which towns are actually NEW for this email (not already active),
  // so repeat submits and abuse can't fire endless welcome emails.
  const newTowns = [];
  towns.forEach(town => {
    let found = false;
    for (let i = 1; i < data.length; i++) {
      if ((data[i][0] || '').toString().trim().toLowerCase() === email &&
          (data[i][1] || '').toString().trim() === town) {
        found = true;
        if ((data[i][2] || '').toString().trim() !== 'active') {
          sheet.getRange(i + 1, 3).setValue('active'); // re-activate after an unsubscribe
          newTowns.push(town);
        }
        break;
      }
    }
    if (!found) { sheet.appendRow([email, town, 'active', new Date()]); newTowns.push(town); }
  });

  // Welcome email — only when something actually changed, at most one per
  // address per hour, and never during a subscribe flood (bot bursts).
  const flooded = bumpCounter('wg_subs', 3600) > 30;
  const cache   = CacheService.getScriptCache();
  if (newTowns.length && !flooded && !cache.get('wl_' + email)) {
    cache.put('wl_' + email, '1', 3600);
    try { sendWelcomeEmail(email, newTowns); } catch (err) { Logger.log('welcome email failed: ' + err); }
  }

  return jsonOut({ ok: true, towns: towns });
}

// One welcome email covering every town they subscribed to (a live sample digest)
function sendWelcomeEmail(email, towns) {
  const props = PropertiesService.getScriptProperties();
  const key   = props.getProperty('RESEND_API_KEY');
  if (!key) { Logger.log('RESEND_API_KEY not set — no welcome email.'); return; }
  const from  = props.getProperty('RESEND_FROM') || "What's Going On <events@hansonsguide.com>";

  let html = '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:0 auto 8px;color:#1C3D55">';
  html += '<p style="font-size:18px;font-weight:700;margin:0 0 4px">You\'re subscribed! 🎉</p>';
  html += '<p style="color:#777;font-size:14px;margin:0">A fresh rundown lands every Wednesday morning for <b>' + esc(towns.join(', ')) + '</b>. Here\'s what\'s coming up:</p>';
  html += '</div>';
  towns.forEach(town => {
    const evs = gatherUpcomingEvents(town);
    html += evs.length
      ? buildEmailBody(town, evs)
      : '<div style="font-family:sans-serif;max-width:560px;margin:0 auto 16px;color:#777;font-size:14px;text-align:center">Nothing listed in ' + esc(town) + ' for the next 7 days yet — you\'ll be the first to know.</div>';
  });
  html += unsubFooter(email, ''); // welcome unsub = remove from all towns
  // Keep the SUBJECT ASCII-only. Non-ASCII (e.g. an em dash) in a mail Subject
  // header gets mangled across clients ("‚Äî"); the HTML body handles Unicode fine.
  sendResend(key, from, email, "Welcome to What's Going On - " + towns.join(' & '), html);
}

// Unsubscribe (GET link in every email)
function handleUnsub(email, town) {
  email = (email || '').toString().trim().toLowerCase();
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SUBSCRIBERS_SHEET);
  let n = 0;
  if (sheet) {
    const data = sheet.getDataRange().getValues();
    for (let i = 1; i < data.length; i++) {
      const e = (data[i][0] || '').toString().trim().toLowerCase();
      const t = (data[i][1] || '').toString().trim();
      if (e === email && (!town || t === town)) { sheet.getRange(i + 1, 3).setValue('unsubscribed'); n++; }
    }
  }
  const msg = n
    ? "You won't get any more What's Going On emails" + (town ? ' for ' + esc(town) : '') + '.'
    : "That address wasn't on the list.";
  return ContentService.createTextOutput(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<div style="font-family:system-ui,sans-serif;max-width:480px;margin:60px auto;text-align:center;color:#1C3D55">' +
    '<h2>You\'re unsubscribed</h2><p style="color:#666">' + msg + '</p>' +
    '<p><a href="https://www.hansonsguide.com" style="color:#5B9BAE">&larr; Back to What\'s Going On</a></p></div>'
  ).setMimeType(ContentService.MimeType.HTML);
}

function webAppUrl() {
  return PropertiesService.getScriptProperties().getProperty('WEB_APP_URL') ||
    (ScriptApp.getService() && ScriptApp.getService().getUrl()) || '';
}

function esc(s) {
  return (s || '').toString()
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtCell(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'America/New_York', 'HH:mm');
  return (v || '').toString().trim();
}

function townSlug(town) {
  return (town || '').toString().toLowerCase().trim().replace(/\s+/g, '-');
}

// This week's events for a hub — the same list the website shows: dated events
// in the next 7 days, plus weekly events placed on their days, minus duplicates.
function gatherUpcomingEvents(town) {
  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const approved = getOrCreateApprovedSheet(ss);
  const rows     = approved.getDataRange().getDisplayValues();
  const ci       = approvedCols_(rows[0]);
  const today    = todayIso_();
  const end      = addDays_(today, 7);
  const want     = (town || '').toString().trim().toLowerCase();

  const evs = [];
  for (let i = 1; i < rows.length; i++) {
    const r    = rows[i];
    const name = cleanName_(r[ci.name]);
    if (!name || isJunkName_(r[ci.name])) continue;
    const hub = (r[ci.loc] || '').toString().trim() || hubForRow(r[ci.town], r[ci.src]);
    if (hub.toLowerCase() !== want) continue;

    const base = {
      name: name, venue: (r[ci.venue] || '').toString(), town: (r[ci.town] || '').toString(),
      category: (r[ci.cat] || '').toString(),
      startTime: normTime_(r[ci.st]), endTime: normTime_(r[ci.et]),
      description: (r[ci.desc] || '').toString(),
    };
    const isRecurring = /^(yes|true|y)$/i.test((r[ci.rec] || '').toString().trim());
    const date = isoDate_(r[ci.date]);

    if (date) {
      if (date < today || date > end) continue;
      const ev = {}; for (const k in base) ev[k] = base[k];
      ev.startDate = date; ev.isRecurring = isRecurring;
      evs.push(ev);
      continue;
    }

    // Undated → a weekly event (happy hours have their own tab on the site)
    if (!isRecurring || base.category.trim().toLowerCase() === 'happy hour') continue;
    const rule     = (r[ci.rule] || '').toString();
    const verified = isoDate_(r[ci.verified]);
    const src      = (r[ci.src] || '').toString().toLowerCase();
    const rereadable = /^https?:\/\//.test(src) && src.indexOf('drive.google.com') === -1;
    if (verified && daysBetween_(verified, today) > (rereadable ? RECURRING_FRESH_DAYS : RECURRING_FRESH_DAYS_MANUAL)) continue;
    const sched = parseSchedule_(rule) || (FULL_DAY_NAME_.test(name) ? parseSchedule_(name) : null);
    if (!sched) continue;
    for (let d = 0; d <= 7; d++) {
      const day = addDays_(today, d);
      if (sched.days.indexOf(weekdayOf_(day)) === -1) continue;
      if (sched.nth && !isNthWeekday_(day, sched.nth)) continue;
      if (!inSeason_(rule, verified || today, day)) continue;
      const ev = {}; for (const k in base) ev[k] = base[k];
      ev.startDate = day; ev.isRecurring = true;
      evs.push(ev);
    }
  }

  // Collapse duplicates: same day and venue, times don't conflict, names say the same thing
  const unique = [];
  evs.forEach(function (e) {
    for (let i = 0; i < unique.length; i++) {
      const u = unique[i];
      if (u.startDate !== e.startDate || !venuesMatch_(u.venue, e.venue)) continue;
      if (!timesCompatible_(u.startTime, e.startTime) || !namesMatch_(u, e)) continue;
      // keep the fuller listing; a one-time listing beats a weekly one
      if (!u.startTime && e.startTime) { u.startTime = e.startTime; u.endTime = e.endTime; }
      if (!u.description && e.description) u.description = e.description;
      if (!e.isRecurring) u.isRecurring = false;
      return;
    }
    unique.push(e);
  });
  unique.sort(function (a, b) {
    return (a.startDate + (a.startTime || '99:99') + a.name).localeCompare(b.startDate + (b.startTime || '99:99') + b.name);
  });
  return unique;
}

// Google Calendar "add" link for one event (same as the site's buttons)
function emailGcalUrl(ev) {
  if (!ev.startDate) return '';
  const ymd = s => s.replace(/-/g, '');
  const tp  = t => { const m = (t || '').match(/^(\d{1,2}):(\d{2})/); return m ? (m[1] + m[2] + '00').padStart(6, '0') : ''; };
  const p = { action: 'TEMPLATE', text: ev.name };
  const st = tp(ev.startTime);
  if (st) {
    let et = tp(ev.endTime);
    if (!et) { const m = (ev.startTime || '').match(/^(\d{1,2}):(\d{2})/); let hh = parseInt(m[1], 10) + 2; if (hh > 23) hh = 23; et = (String(hh).padStart(2, '0') + m[2] + '00'); }
    p.dates = ymd(ev.startDate) + 'T' + st + '/' + ymd(ev.startDate) + 'T' + et;
    p.ctz = 'America/New_York';
  } else {
    const a = ev.startDate.split('-').map(Number); const nd = new Date(a[0], a[1] - 1, a[2] + 1);
    p.dates = ymd(ev.startDate) + '/' + ('' + nd.getFullYear() + String(nd.getMonth() + 1).padStart(2, '0') + String(nd.getDate()).padStart(2, '0'));
  }
  const loc = [ev.venue, ev.town].filter(Boolean).join(', '); if (loc) p.location = loc;
  p.details = [ev.description, 'via hansonsguide.com'].filter(Boolean).join('\n\n');
  if (ev.isRecurring) {
    const a = ev.startDate.split('-').map(Number); const wd = new Date(a[0], a[1] - 1, a[2]).getDay();
    const byday = ['SU','MO','TU','WE','TH','FR','SA'][wd];
    if (byday) p.recur = 'RRULE:FREQ=WEEKLY;BYDAY=' + byday;
  }
  return 'https://calendar.google.com/calendar/render?' +
    Object.keys(p).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(p[k])).join('&');
}

const DIGEST_ONEOFF_CAP = 24; // max one-time events listed; rest → "see the site"
const DIGEST_RECUR_CAP  = 15; // max weekly regulars listed

function buildEmailBody(town, evs) {
  const tz = 'America/New_York';
  const fmtTime = t => { const m = (t || '').match(/^(\d{1,2}):(\d{2})/); if (!m) return ''; let hh = parseInt(m[1], 10); const mn = m[2]; const ap = hh >= 12 ? 'PM' : 'AM'; hh = hh % 12 || 12; return mn === '00' ? (hh + ' ' + ap) : (hh + ':' + mn + ' ' + ap); };
  const dt      = iso => { const a = iso.split('-').map(Number); return new Date(a[0], a[1] - 1, a[2]); };
  const dayName = iso => Utilities.formatDate(dt(iso), tz, 'EEEE, MMM d');
  const weekday = iso => Utilities.formatDate(dt(iso), tz, 'EEEE');

  // Split: one-time events get featured by day; recurring collapse into a footer
  const oneOff = evs.filter(e => !e.isRecurring);
  const seen = {}, recurring = [];
  evs.filter(e => e.isRecurring).forEach(e => {
    const k = (e.name + '|' + e.venue + '|' + e.startTime).toLowerCase();
    if (!seen[k]) { seen[k] = true; recurring.push(e); }
  });

  const counts = [];
  if (oneOff.length)    counts.push(oneOff.length + ' happening');
  if (recurring.length) counts.push(recurring.length + ' weekly regular' + (recurring.length === 1 ? '' : 's'));

  let html = '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:0 auto 16px;color:#1C3D55;background:#F4EFE9;padding:24px;border-radius:12px">';
  html += '<h1 style="font-size:22px;margin:0 0 2px">What\'s Going On in ' + esc(town) + '</h1>';
  html += '<p style="color:#777;margin:0 0 4px;font-size:14px">The next 7 days &middot; ' + counts.join(' &middot; ') + '</p>';

  // Featured one-time events, grouped by day
  let curDay = '';
  oneOff.slice(0, DIGEST_ONEOFF_CAP).forEach(ev => {
    if (ev.startDate !== curDay) {
      curDay = ev.startDate;
      html += '<div style="background:#1C3D55;color:#ffffff;font-size:15px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;padding:9px 14px;border-radius:8px;margin:24px 0 12px">' + esc(dayName(ev.startDate)) + '</div>';
    }
    const time = fmtTime(ev.startTime);
    const cal  = emailGcalUrl(ev);
    html += '<div style="margin:0 0 14px;padding-left:4px">';
    html += '<div style="font-weight:600;font-size:15px">' + esc(ev.name) + '</div>';
    html += '<div style="color:#666;font-size:13px">' + [esc(ev.venue), esc(time)].filter(Boolean).join(' &middot; ') + '</div>';
    if (cal) html += '<a href="' + cal + '" style="color:#5B9BAE;font-size:12px;font-weight:600;text-decoration:none">+ Add to Google Calendar</a>';
    html += '</div>';
  });
  if (oneOff.length > DIGEST_ONEOFF_CAP) {
    html += '<p style="color:#777;font-size:13px;margin:4px 0 0;padding-left:4px">+ ' + (oneOff.length - DIGEST_ONEOFF_CAP) + ' more this week &mdash; see the site</p>';
  }

  // Compact "every week" footer for recurring events
  if (recurring.length) {
    html += '<div style="background:#5B9BAE;color:#ffffff;font-size:13px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;padding:8px 14px;border-radius:8px;margin:26px 0 10px">&#128257; Every week</div>';
    recurring.slice(0, DIGEST_RECUR_CAP).forEach(ev => {
      const time = fmtTime(ev.startTime);
      const cal  = emailGcalUrl(ev);
      const meta = [esc(ev.venue), weekday(ev.startDate) + 's', esc(time)].filter(Boolean).join(' &middot; ');
      html += '<div style="margin:0 0 7px;padding-left:4px;font-size:13px">';
      html += '<span style="font-weight:600">' + esc(ev.name) + '</span> <span style="color:#666">' + meta + '</span>';
      if (cal) html += ' <a href="' + cal + '" style="color:#5B9BAE;text-decoration:none">+cal</a>';
      html += '</div>';
    });
    if (recurring.length > DIGEST_RECUR_CAP) {
      html += '<p style="color:#777;font-size:13px;margin:4px 0 0;padding-left:4px">+ ' + (recurring.length - DIGEST_RECUR_CAP) + ' more weekly &mdash; see the site</p>';
    }
  }

  const path = town.toLowerCase() === 'bristol' ? '' : '/' + townSlug(town);
  html += '<div style="margin-top:22px;padding-top:12px;border-top:1px solid #ddd"><a href="https://www.hansonsguide.com' + path + '" style="color:#5B9BAE;font-weight:600;text-decoration:none">See everything on the site &rarr;</a></div>';
  html += '</div>';
  return html;
}

// Standalone footer (sits below the card). town='' → unsubscribe from everything.
function unsubFooter(email, town) {
  const url = webAppUrl() + '?unsub=' + encodeURIComponent(email) + (town ? '&town=' + encodeURIComponent(town) : '');
  const what = town ? (esc(town) + ' events') : 'these emails';
  return '<p style="color:#aaa;font-size:11px;margin:4px auto 0;max-width:560px;text-align:center;font-family:sans-serif">' +
    'You subscribed to ' + what + ' on hansonsguide.com.<br>' +
    '<a href="' + url + '" style="color:#aaa">Unsubscribe</a></p>';
}

function sendResend(key, from, to, subject, html) {
  const resp = UrlFetchApp.fetch('https://api.resend.com/emails', {
    method: 'post', contentType: 'application/json; charset=utf-8',
    headers: { Authorization: 'Bearer ' + key },
    payload: JSON.stringify({ from: from, to: [to], subject: subject, html: html }),
    muteHttpExceptions: true,
  });
  if (resp.getResponseCode() >= 300) {
    Logger.log('Resend error ' + resp.getResponseCode() + ' for ' + to + ': ' + resp.getContentText().substring(0, 200));
    return false;
  }
  return true;
}

// Wednesday 8 AM trigger → one digest per town to its active subscribers,
// then a short "is everything healthy?" email to the owner.
function sendWeeklyEmails() {
  const digest = { sent: 0, failed: 0, towns: 0, error: '' };
  try {
    sendWeeklyDigests_(digest);
  } catch (err) {
    digest.error = err.message;
    throw err;
  } finally {
    try { sendHealthReport(digest); }
    catch (err) { Logger.log('Weekly check email failed: ' + err.message); }
  }
}

function sendWeeklyDigests_(digest) {
  const props = PropertiesService.getScriptProperties();
  const key   = props.getProperty('RESEND_API_KEY');
  if (!key) { Logger.log('RESEND_API_KEY not set — skipping weekly email.'); return; }
  const from  = props.getProperty('RESEND_FROM') || "What's Going On <events@hansonsguide.com>";

  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const subSheet = ss.getSheetByName(SUBSCRIBERS_SHEET);
  if (!subSheet) { Logger.log('No Subscribers sheet yet.'); return; }

  const subs = subSheet.getDataRange().getValues();
  const byTown = {};
  for (let i = 1; i < subs.length; i++) {
    const email  = (subs[i][0] || '').toString().trim();
    const town   = (subs[i][1] || '').toString().trim() || 'Bristol';
    const status = (subs[i][2] || '').toString().trim().toLowerCase();
    if (!email || status === 'unsubscribed') continue;
    (byTown[town] = byTown[town] || []).push(email);
  }

  for (const town in byTown) {
    const evs = gatherUpcomingEvents(town);
    if (!evs.length) { Logger.log('No upcoming events for ' + town + ' — skipping send.'); continue; }
    const body    = buildEmailBody(town, evs);
    const subject = 'This week in ' + town + ': ' + evs.length + ' thing' + (evs.length === 1 ? '' : 's') + ' to do';
    digest.towns++;
    for (const email of byTown[town]) {
      if (sendResend(key, from, email, subject, body + unsubFooter(email, town))) digest.sent++;
      else digest.failed++;
      Utilities.sleep(600); // stay under Resend rate limits
    }
    Logger.log('Sent ' + byTown[town].length + ' for ' + town + ' (' + evs.length + ' events)');
  }
  Logger.log('Weekly email done. Total sent: ' + digest.sent);
}

// ═══════════════════════════════════════════════════════════════════════════
// WEEKLY CHECK — one short email to the owner
// ═══════════════════════════════════════════════════════════════════════════
// Says whether the week's scan ran, what failed, how many events each area
// has coming up, and what Claude cost. Goes to the OWNER_EMAIL script
// property, or to the account that owns the triggers when that isn't set.

// Works out the state of the system. Returns { problems: [...], facts: [...] }.
function healthSummary_(digest) {
  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const today    = todayIso_();
  const problems = [];
  const facts    = [];

  // Sources
  const raw  = getRawSheet(ss).getDataRange().getDisplayValues();
  const pc   = findCol(raw[0], 'processed');
  const uc   = findCol(raw[0], 'url');
  const nc   = findCol(raw[0], 'notes');
  const rc   = findCol(raw[0], 'rescan');
  let total = 0, errors = [], held = 0, waiting = 0, active = 0, scannedThisWeek = 0, newest = '';
  for (let i = 1; i < raw.length; i++) {
    const url   = uc !== -1 ? (raw[i][uc] || '').toString().trim() : '';
    const notes = nc !== -1 ? (raw[i][nc] || '').toString().trim() : '';
    if (!url && !notes) continue;
    total++;
    const status = pc !== -1 ? (raw[i][pc] || '').toString().trim() : '';
    const policy = rc !== -1 ? (raw[i][rc] || '').toString().trim().toLowerCase().split(':')[0] : '';
    const label  = (url || notes).substring(0, 70);
    if (status.indexOf('error') === 0) errors.push(label + ' — ' + status.replace(/^error:?\s*/, ''));
    else if (status.indexOf('held') === 0) held++;
    else if (status.indexOf('done') !== 0) waiting++;
    if (policy !== 'no' && url) active++;
    const last = lastScanDate_(status);
    if (last > newest) newest = last;
    if (last && daysBetween_(last, today) <= 8) scannedThisWeek++;
  }
  facts.push(total + ' sources, ' + active + ' still being re-read; ' + scannedThisWeek + ' read in the last 8 days' +
    (newest ? ' (latest ' + newest + ')' : ''));
  if (active > 0 && scannedThisWeek === 0) {
    problems.push('No source has been read in the last 8 days' + (newest ? ' (the latest was ' + newest + ')' : '') +
      '. The Sunday scan may not be running — check the triggers in Apps Script.');
  }
  if (errors.length) {
    problems.push(errors.length + ' source' + (errors.length === 1 ? '' : 's') + ' failed: ' +
      errors.slice(0, 6).join('; ') + (errors.length > 6 ? '; and ' + (errors.length - 6) + ' more' : '') +
      '. Run resetErrors, then runNow, to try them again.');
  }
  if (held)    problems.push(held + ' submission' + (held === 1 ? ' is' : 's are') + ' being held by the flood guard. Run releaseHeld to let them through.');
  if (waiting) problems.push(waiting + ' submission' + (waiting === 1 ? ' has' : 's have') + ' not been processed yet. Run runNow if this number is not shrinking.');

  // Events
  const approved = ss.getSheetByName(APPROVED_SHEET_NAME);
  const all  = approved ? approved.getDataRange().getDisplayValues() : [[]];
  const locCol = approvedCols_(all[0]).loc;
  const inArea = {};
  for (let i = 1; i < all.length; i++) {
    const hub = locCol !== -1 ? (all[i][locCol] || '').toString().trim() : '';
    if (hub) inArea[hub] = (inArea[hub] || 0) + 1;
  }
  const perArea = KNOWN_HUBS.map(function (hub) {
    const n = gatherUpcomingEvents(hub).length;
    // An area nobody has added sources for yet is empty on purpose, not broken
    if (n === 0 && inArea[hub]) problems.push(hub + ' has nothing listed for the next 7 days.');
    return hub + ' ' + n;
  });
  facts.push(Math.max(0, all.length - 1) + ' rows in the sheet. Listed for the next 7 days: ' + perArea.join(', '));

  // Digest
  if (digest) {
    facts.push('Wednesday email: ' + digest.sent + ' sent across ' + digest.towns + ' area' + (digest.towns === 1 ? '' : 's'));
    if (digest.failed) problems.push(digest.failed + ' subscriber email' + (digest.failed === 1 ? '' : 's') + ' failed to send. Check the Resend dashboard.');
    if (digest.error)  problems.push('The Wednesday email stopped with an error: ' + digest.error);
  }

  // Claude usage since the last check
  let usage = {};
  try { usage = JSON.parse(PropertiesService.getScriptProperties().getProperty(USAGE_PROP) || '{}'); } catch (err) {}
  if (usage.calls) {
    const cost = (usage.input || 0) / 1e6 * PRICE_IN_PER_MTOK + (usage.output || 0) / 1e6 * PRICE_OUT_PER_MTOK;
    facts.push('Claude since ' + usage.since + ': ' + usage.calls + ' pages read, about $' + cost.toFixed(2) +
      ' (' + Math.round((usage.input || 0) / 1000) + 'k tokens in, ' + Math.round((usage.output || 0) / 1000) + 'k out)');
  } else {
    facts.push('Claude: no pages read since the last check');
  }

  return { problems: problems, facts: facts };
}

function sendHealthReport(digest) {
  const props = PropertiesService.getScriptProperties();
  const key   = props.getProperty('RESEND_API_KEY');
  const h     = healthSummary_(digest);
  Logger.log('Weekly check — ' + (h.problems.length ? h.problems.length + ' problem(s)' : 'all good') + '\n' +
    h.problems.concat(h.facts).join('\n'));
  if (!key) { Logger.log('RESEND_API_KEY not set — weekly check not emailed.'); return h; }

  const to = (props.getProperty('OWNER_EMAIL') || Session.getEffectiveUser().getEmail() || '').toString().trim();
  if (!to) { Logger.log('No owner address — set the OWNER_EMAIL script property.'); return h; }
  const from = props.getProperty('RESEND_FROM') || "What's Going On <events@hansonsguide.com>";
  const n = h.problems.length;
  const subject = "What's Going On weekly check: " + (n ? n + ' thing' + (n === 1 ? '' : 's') + ' to look at' : 'all good');
  const list = function (items) { return '<ul>' + items.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('') + '</ul>'; };
  const html = '<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#111">' +
    (n ? '<p><b>Needs a look</b></p>' + list(h.problems) : '<p><b>Everything ran normally this week.</b></p>') +
    '<p><b>This week</b></p>' + list(h.facts) + '</div>';
  if (sendResend(key, from, to, subject, html)) {
    props.deleteProperty(USAGE_PROP); // start next week's count from zero
    Logger.log('Weekly check sent.');
  }
  return h;
}

// Run by hand to see the weekly check now (it is emailed to you as well).
function sendHealthReportNow() { sendHealthReport(null); }

// Preview: emails this week's Bristol digest to YOU only
function sendWeeklyTest() {
  const props = PropertiesService.getScriptProperties();
  const key   = props.getProperty('RESEND_API_KEY');
  if (!key) { Logger.log('Set RESEND_API_KEY first.'); return; }
  const from  = props.getProperty('RESEND_FROM') || "What's Going On <events@hansonsguide.com>";
  const me    = Session.getActiveUser().getEmail();
  const town  = 'Bristol';
  const evs   = gatherUpcomingEvents(town);
  if (!evs.length) { Logger.log('No upcoming events for ' + town + ' in the next 7 days.'); return; }
  const ok = sendResend(key, from, me, '[TEST] This week in ' + town, buildEmailBody(town, evs) + unsubFooter(me, town));
  Logger.log(ok ? ('Test sent to ' + me + ' (' + evs.length + ' events)') : 'Test send failed — check log.');
}

// ═══════════════════════════════════════════════════════════════════════════
// MANUAL HELPERS
// ═══════════════════════════════════════════════════════════════════════════

function runNow()      { resetQueueChain_(); processNewSubmissions(); }
function resetErrors() { _resetRows(s => s.startsWith('error') || isStuckProcessing(s)); }

/** Clear rows that finished with 0 events (e.g. short notes wrongly skipped) → retry them. */
function resetEmpty()  { _resetRows(s => /— 0 events (found|\()/i.test(s)); }
function releaseHeld() { _resetRows(s => s.startsWith('held')); resetQueueChain_(); processNewSubmissions(); }

// One-time cleanup: delete duplicate rows already in the Approved Events tab
// (same date + name + venue, ignoring punctuation/time-format). Keeps the first.
function dedupeApprovedEvents() {
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getOrCreateApprovedSheet(ss);
  const data  = sheet.getDataRange().getValues();
  const seen  = {};
  const toDelete = [];
  for (let i = 1; i < data.length; i++) {
    // cols: 0=name, 1=venue, 4=start date
    const k = eventKey(data[i][1], data[i][0], data[i][4]);
    if (k.length <= 3) continue; // skip blank rows
    if (seen[k]) toDelete.push(i + 1); else seen[k] = true;
  }
  // Delete bottom-up so row indices stay valid
  for (let j = toDelete.length - 1; j >= 0; j--) sheet.deleteRow(toDelete[j]);
  Logger.log('Removed ' + toDelete.length + ' duplicate event rows.');
}

// ═══════════════════════════════════════════════════════════════════════════
// KEEPING THE "Approved Events" TAB TIDY
// ═══════════════════════════════════════════════════════════════════════════

function approvedCols_(header) {
  const col = function (name) {
    return header.findIndex(function (x) { return x.toString().trim().toLowerCase() === name; });
  };
  return {
    name: col('event name'), venue: col('venue'), town: col('town'), cat: col('category'),
    date: col('start date'), st: col('start time'), et: col('end time'), rec: col('recurring?'),
    rule: col('recurrence rule'), desc: col('description'), src: col('source link'),
    verified: col('last verified'), cost: col('cost'), loc: col('location'),
  };
}

function topEntry_(counts) {
  let best = null;
  for (const k in counts) if (!best || counts[k] > best[1]) best = [k, counts[k]];
  return best;
}
function sumCounts_(counts) { let n = 0; for (const k in counts) n += counts[k]; return n; }

// Give every row an area. One venue's calendar belongs to one area, so the
// decision is made per SOURCE: if any of its rows were filed under an area on
// purpose, the untagged ones follow; otherwise its towns vote (80%+ wins);
// otherwise each row goes by its own town. A town from a different area than
// the row ends up in is a mislabel and is replaced by the town that source
// normally uses. Changes `rows` in place.
function resolveAreas_(rows, ci) {
  const bySource = {};
  rows.forEach(function (r) {
    const src = (r[ci.src] || '').toString().trim();
    if (!src) return;
    const t = bySource[src] || (bySource[src] = { tags: {}, towns: {}, townNames: {} });
    const tag = hubByName_(r[ci.loc]);
    if (tag) t.tags[tag] = (t.tags[tag] || 0) + 1;
    const town = (r[ci.town] || '').toString().trim();
    const th = hubFromTown_(town);
    if (th) {
      t.towns[th] = (t.towns[th] || 0) + 1;
      const names = t.townNames[th] || (t.townNames[th] = {});
      names[town] = (names[town] || 0) + 1;
    }
  });

  let tagged = 0, townFixed = 0;
  rows.forEach(function (r) {
    const src = (r[ci.src] || '').toString().trim();
    const t = bySource[src];
    let area = hubByName_(r[ci.loc]) || (r[ci.loc] || '').toString().trim();
    if (!area) {
      if (t) {
        const tag = topEntry_(t.tags), town = topEntry_(t.towns);
        if (tag) area = tag[0];
        else if (town && town[1] / sumCounts_(t.towns) >= 0.8) area = town[0];
      }
      if (!area) area = hubForRow(r[ci.town], src);
      r[ci.loc] = area;
      tagged++;
    }
    const own = hubFromTown_(r[ci.town]);
    if (own && hubByName_(area) && own !== area) {
      const usual = t ? topEntry_(t.townNames[area] || {}) : null;
      r[ci.town] = usual ? usual[0] : '';
      townFixed++;
    }
  });
  return { tagged: tagged, townFixed: townFixed };
}

// What the OLD script did to find a weekday: any word merely containing a day
// abbreviation counted ("Monthly" → Monday, "Sunset" → Sunday). Used only to
// recognise rows that old bug created.
function oldLooseWeekday_(value) {
  if (!value) return null;
  const k = String(value).toLowerCase().trim();
  if (k in WEEKDAY_MAP) return WEEKDAY_MAP[k];
  for (const key in WEEKDAY_MAP) if (k.indexOf(key) !== -1) return WEEKDAY_MAP[key];
  return null;
}

// The clean-up itself, as plain data in → data out (no spreadsheet calls):
//  1. tag every row with its area (and fix towns from the wrong area)
//  2. drop members-only junk, events that are over, and weekly rows nobody
//     has confirmed in months
//  3. with opts.collapse: turn the old one-row-per-week copies of a weekly
//     event into ONE undated row
//  4. merge duplicates
// rows: display strings, without the header row.
function tidyRows_(header, rows, today, opts) {
  opts = opts || {};
  const ci = approvedCols_(header);
  const stats = { before: rows.length, blank: 0, junk: 0, over: 0, stale: 0, foldedIntoWeekly: 0, duplicates: 0, tagged: 0, townFixed: 0, venueFixed: 0, after: 0 };
  const cell = function (r, i) { return (r[i] || '').toString().trim(); };
  const isRec = function (r) { return /^(yes|true|y)$/i.test(cell(r, ci.rec)); };
  const isHH  = function (r) { return cell(r, ci.cat).toLowerCase() === 'happy hour'; };

  let live = rows.map(function (r) { return r.slice(); }).filter(function (r) {
    if (cell(r, ci.name)) return true;
    stats.blank++; return false;
  });

  // 1. Areas — before anything is dropped, so old rows still count as evidence
  const a = resolveAreas_(live, ci);
  stats.tagged = a.tagged; stats.townFixed = a.townFixed;

  // Per-source summary (used to tag the submissions tab)
  const sources = {};
  live.forEach(function (r) {
    const src = cell(r, ci.src);
    if (!src) return;
    const s = sources[src] || (sources[src] = { hubs: {}, towns: {} });
    const hub = cell(r, ci.loc), town = cell(r, ci.town);
    if (hub) s.hubs[hub] = (s.hubs[hub] || 0) + 1;
    if (town && hubFromTown_(town) === hub) s.towns[town] = (s.towns[town] || 0) + 1;
  });
  for (const src in sources) {
    const h = topEntry_(sources[src].hubs), t = topEntry_(sources[src].towns);
    sources[src] = { hub: h ? h[0] : '', town: t ? t[0] : '' };
  }

  // 2. Junk, tidy names / dates / times
  live = live.filter(function (r) {
    if (isJunkName_(r[ci.name])) { stats.junk++; return false; }
    return true;
  });
  live.forEach(function (r) {
    r[ci.name] = cleanName_(r[ci.name]);
    r[ci.date] = isoDate_(r[ci.date]);
    r[ci.st]   = normTime_(r[ci.st]) || cell(r, ci.st);
    r[ci.et]   = normTime_(r[ci.et]) || cell(r, ci.et);
    r[ci.verified] = isoDate_(r[ci.verified]) || cell(r, ci.verified);
  });

  // One spelling per venue (the most common one already in the sheet)
  const knownVenues = live.map(function (r) { return venueEntry_(r[ci.venue], cell(r, ci.src)); });
  live.forEach(function (r) {
    const v = pickVenueSpelling_(r[ci.venue], cell(r, ci.src), knownVenues);
    if (v && v !== cell(r, ci.venue)) { r[ci.venue] = v; stats.venueFixed++; }
  });

  const cutoff  = addDays_(today, -2);
  const dated   = [];
  const undated = [];
  const groups  = {};

  live.forEach(function (r) {
    const date = r[ci.date];
    if (!date) { undated.push(r); return; }

    // 3. Old-style weekly copies → collect them for folding into one row
    if (opts.collapse && isRec(r) && !isHH(r)) {
      const rule = cell(r, ci.rule), name = cell(r, ci.name);
      const wd   = weekdayOf_(date);
      const base = [cell(r, ci.src), normVenue_(r[ci.venue]), norm_(name), r[ci.st]].join('|');
      let key, kind;
      if (parseDays_(rule).length > 0) { key = base + '|rule:' + parseDays_(rule).join(','); kind = 'rule'; }
      else if (rule && oldLooseWeekday_(rule) === wd && !FULL_DAY_NAME_.test(name)) { key = base + '|loose'; kind = 'loose'; }
      else { key = base + '|' + wd; kind = 'day'; }
      const g = groups[key] || (groups[key] = { kind: kind, wd: wd, rows: [] });
      g.rows.push(r);
      return;
    }

    if (date < cutoff) { stats.over++; return; }
    dated.push(r);
  });

  Object.keys(groups).forEach(function (key) {
    const g = groups[key];
    let maxDate = '', maxVerified = '', rep = g.rows[0];
    g.rows.forEach(function (r) {
      if (r[ci.date] > maxDate) maxDate = r[ci.date];
      const v = cell(r, ci.verified);
      if (v > maxVerified) maxVerified = v;
      const better = v > cell(rep, ci.verified) ||
        (v === cell(rep, ci.verified) && cell(r, ci.desc).length > cell(rep, ci.desc).length);
      if (better) rep = r;
    });
    // A lone dated row that isn't clearly a weekly pattern stays a dated row
    if (g.rows.length < 2 && g.kind !== 'rule') {
      g.rows.forEach(function (r) { if (r[ci.date] < cutoff) stats.over++; else dated.push(r); });
      return;
    }
    // No dates left in the future → the old copies ran out; it is over
    if (maxDate < addDays_(today, -7)) { stats.over += g.rows.length; return; }

    const row  = rep.slice();
    const rule = cell(rep, ci.rule);
    row[ci.date] = '';
    row[ci.rec]  = 'Yes';
    row[ci.rule] = g.kind === 'day' ? 'Every ' + DAY_NAMES[g.wd] + (rule ? ' (' + rule + ')' : '') : rule;
    row[ci.verified] = maxVerified;
    undated.push(row);
    stats.foldedIntoWeekly += g.rows.length - 1;
  });

  // Undated rows: drop the stale and the finished, then merge duplicates
  const keptUndated = [];
  undated.forEach(function (r) {
    const verified = isoDate_(r[ci.verified]);
    // Happy hours and specials expire like everything else: a deal the venue
    // stopped listing months ago is the most likely thing here to be wrong.
    if (verified && daysBetween_(verified, today) > RECURRING_KEEP_DAYS) { stats.stale++; return; }
    if (!isHH(r)) {
      const w = ruleWindow_(cell(r, ci.rule), verified || today);
      if (w && w.end && w.end < addDays_(today, -14)) { stats.over++; return; }
    }
    const mine = { name: r[ci.name], startTime: r[ci.st], category: r[ci.cat] };
    const sig  = parseDays_(cell(r, ci.rule)).join(',');
    for (let i = 0; i < keptUndated.length; i++) {
      const k = keptUndated[i];
      if (isHH(k) !== isHH(r)) continue;
      if (cell(k, ci.loc) !== cell(r, ci.loc)) continue;
      if (!venuesMatch_(k[ci.venue], r[ci.venue])) continue;
      if (parseDays_(cell(k, ci.rule)).join(',') !== sig) continue;
      const exact = norm_(k[ci.name]) === norm_(r[ci.name]);
      const fuzzy = timesCompatible_(k[ci.st], r[ci.st]) &&
        namesMatch_({ name: k[ci.name], startTime: k[ci.st], category: k[ci.cat] }, mine);
      if (!exact && !fuzzy) continue;
      // keep the more recently confirmed wording; fill its gaps from the other
      const newer = cell(r, ci.verified) > cell(k, ci.verified);
      const keep = newer ? r.slice() : k, other = newer ? k : r;
      [ci.st, ci.et, ci.desc, ci.cost, ci.rule].forEach(function (c) {
        if (c !== -1 && !cell(keep, c) && cell(other, c)) keep[c] = other[c];
      });
      keptUndated[i] = keep;
      stats.duplicates++;
      return;
    }
    keptUndated.push(r);
  });

  // Dated rows: exact duplicates only (the website merges the fuzzy ones)
  const seen = {};
  const keptDated = dated.filter(function (r) {
    const k = eventKey(r[ci.venue], r[ci.name], r[ci.date]) + '|' + cell(r, ci.loc);
    if (seen[k]) { stats.duplicates++; return false; }
    seen[k] = true; return true;
  });

  keptDated.sort(function (x, y) {
    return (x[ci.date] + (x[ci.st] || '99:99') + x[ci.name]).localeCompare(y[ci.date] + (y[ci.st] || '99:99') + y[ci.name]);
  });
  keptUndated.sort(function (x, y) {
    return (cell(x, ci.loc) + '|' + norm_(x[ci.venue]) + '|' + norm_(x[ci.name]))
      .localeCompare(cell(y, ci.loc) + '|' + norm_(y[ci.venue]) + '|' + norm_(y[ci.name]));
  });

  const out = keptDated.concat(keptUndated);
  stats.after = out.length;
  return { rows: out, stats: stats, sources: sources };
}

// Replace the tab's data rows with `rows` in one go (header row untouched).
// Cells are stored as plain text so dates and times stay exactly as written.
function rewriteApproved_(sheet, rows) {
  const lastRow = sheet.getLastRow();
  const width   = Math.max(sheet.getLastColumn(), APPROVED_HEADERS.length);
  if (rows.length === 0 && lastRow > 21) {
    throw new Error('Refusing to empty the Approved Events tab (' + (lastRow - 1) + ' rows) — nothing was changed.');
  }
  const out = rows.map(function (r) {
    const row = r.slice(0, width);
    while (row.length < width) row.push('');
    return row;
  });
  if (out.length) {
    const rng = sheet.getRange(2, 1, out.length, width);
    rng.setNumberFormat('@');
    rng.setValues(out);
  }
  const extra = lastRow - 1 - out.length;
  if (extra > 0) {
    sheet.getRange(out.length + 2, 1, extra, width).clearContent();
    try { sheet.deleteRows(out.length + 2, extra); } catch (err) { /* blank rows are harmless */ }
  }
  SpreadsheetApp.flush();
}

// Fill in the Location / Town columns on the submissions tab from what each
// source's events turned out to be, so future scans are filed correctly.
function tagSources_(ss, sources) {
  const rawSheet = getRawSheet(ss);
  ensureRawColumn(rawSheet, 'Location');
  ensureRawColumn(rawSheet, 'Town');
  const data   = rawSheet.getDataRange().getValues();
  const urlCol = findCol(data[0], 'url', 'link');
  const locCol = findCol(data[0], 'location', 'hub', 'area');
  const townCol = findCol(data[0], 'town');
  if (urlCol === -1 || locCol === -1 || data.length < 2) return 0;
  const locs  = [], towns = [];
  let n = 0;
  for (let r = 1; r < data.length; r++) {
    const url = (data[r][urlCol] || '').toString().trim();
    let loc   = (data[r][locCol] || '').toString().trim();
    let town  = townCol !== -1 ? (data[r][townCol] || '').toString().trim() : '';
    const s = sources[url];
    if (s) {
      if (!loc && s.hub) { loc = s.hub; n++; }
      if (!town && s.town && hubFromTown_(s.town) === loc) town = s.town;
    }
    locs.push([loc]); towns.push([town]);
  }
  rawSheet.getRange(2, locCol + 1, locs.length, 1).setValues(locs);
  if (townCol !== -1) rawSheet.getRange(2, townCol + 1, towns.length, 1).setValues(towns);
  return n;
}

const BACKUP_SUFFIX = ' (Approved Events backup)';

// ── RUN THIS ONCE after pasting this version: tidyUpEvents ──────────────────
// Makes a backup copy of the Approved Events tab, then: files every event
// under its area, removes finished events and members-only junk, folds the
// old one-row-per-week copies of each weekly event into a single row, merges
// duplicates, and restarts the re-scan so everything is freshly confirmed.
// Safe to run again. To put things back exactly as they were: undoTidyUp
function tidyUpEvents() {
  const ss   = SpreadsheetApp.getActiveSpreadsheet();
  const lock = LockService.getScriptLock();
  lock.waitLock(60 * 1000);
  let result;
  try {
    const sheet = getOrCreateApprovedSheet(ss);
    const stamp = Utilities.formatDate(new Date(), EASTERN, 'yyyy-MM-dd HH.mm.ss');
    sheet.copyTo(ss).setName(stamp + BACKUP_SUFFIX);

    const data = sheet.getDataRange().getDisplayValues();
    result = tidyRows_(data[0], data.slice(1), todayIso_(), { collapse: true });
    rewriteApproved_(sheet, result.rows);
    const tagged = tagSources_(ss, result.sources);

    const s = result.stats;
    Logger.log('Tidy-up done. ' + s.before + ' rows → ' + s.after + ' rows.');
    Logger.log('  finished events removed: ' + s.over + ' · weekly copies folded into one row: ' + s.foldedIntoWeekly +
      ' · duplicates merged: ' + s.duplicates + ' · junk removed: ' + s.junk + ' · stale weekly rows removed: ' + s.stale);
    Logger.log('  rows given an area: ' + s.tagged + ' · towns corrected: ' + s.townFixed + ' · sources tagged: ' + tagged);
    const perArea = {};
    const ci = approvedCols_(data[0]);
    result.rows.forEach(function (r) { perArea[r[ci.loc]] = (perArea[r[ci.loc]] || 0) + 1; });
    Logger.log('  rows per area now: ' + JSON.stringify(perArea));
    Logger.log('  Backup tab: "' + stamp + BACKUP_SUFFIX + '" (delete it once you are happy).');
  } finally {
    lock.releaseLock();
  }
  // The old rule put a web page to sleep whenever a re-scan found nothing NEW,
  // even though its events were still there. Wake those up (photos / notes stay off).
  const woke = wakeDormantSources_(ss);
  Logger.log('Sleeping web sources woken for re-scan: ' + woke);

  // Work through the waiting re-scans so every weekly event gets re-confirmed
  resetQueueChain_();
  scheduleContinue_(15 * 1000);
  Logger.log('Re-scan of waiting sources starts in a few seconds and runs in the background (up to about an hour).');
}

function wakeDormantSources_(ss) {
  const rawSheet     = getRawSheet(ss);
  ensureRawColumn(rawSheet, 'Rescan');
  const processedCol = getOrAddProcessedCol(rawSheet);
  const data         = rawSheet.getDataRange().getValues();
  const urlCol       = findCol(data[0], 'url', 'link');
  const rescanCol    = findCol(data[0], 'rescan');
  if (urlCol === -1 || rescanCol === -1) return 0;
  let n = 0;
  for (let row = 1; row < data.length; row++) {
    const url    = (data[row][urlCol] || '').toString().trim();
    const rescan = (data[row][rescanCol] || '').toString().trim().toLowerCase();
    const status = (data[row][processedCol - 1] || '').toString().trim();
    if (!/^https?:\/\//i.test(url) || rescan !== 'no' || !status.startsWith('done')) continue;
    rawSheet.getRange(row + 1, rescanCol + 1).setValue('yes');
    rawSheet.getRange(row + 1, processedCol).setValue('recheck');
    n++;
  }
  return n;
}

// ── Run after a big re-scan if odd dates showed up: removeMadeUpDates ───────
// Re-reads each web page that added dated events in the last few days (no
// Claude calls, so it costs nothing) and removes the events whose dates the
// page doesn't actually list. Makes a backup tab first; undoTidyUp restores it.
function removeMadeUpDates(daysBack) {
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const today = todayIso_();
  const since = addDays_(today, -(typeof daysBack === 'number' ? daysBack : 3));
  const lock  = LockService.getScriptLock();
  lock.waitLock(60 * 1000);
  try {
    const sheet = getOrCreateApprovedSheet(ss);
    const data  = sheet.getDataRange().getDisplayValues();
    const ci    = approvedCols_(data[0]);
    const rows  = data.slice(1);
    const latest = addDays_(today, MONTHS_AHEAD * 31 + 14);

    const bySource = {};
    rows.forEach(function (r, i) {
      const src = (r[ci.src] || '').toString().trim();
      const day = isoDate_(r[ci.date]);
      if (!day || day < today || !/^https?:\/\//i.test(src) || src.indexOf('drive.google.com') !== -1) return;
      if (isoDate_(r[ci.verified]) < since) return;
      (bySource[src] || (bySource[src] = [])).push(i);
    });

    const remove = {};
    const started = Date.now();
    Object.keys(bySource).forEach(function (src) {
      if (Date.now() - started > 4.5 * 60 * 1000) { Logger.log('Out of time — run again to check: ' + src); return; }
      let text = '';
      try { text = fetchPageText(src) || ''; } catch (err) { text = ''; }
      if (!text) { Logger.log('Could not read ' + src + ' — its events were left alone.'); return; }
      const pageDates = datesOnPage_(text);
      const over = pageIsOver_(pageDates, today);
      bySource[src].forEach(function (i) {
        const day = isoDate_(rows[i][ci.date]);
        const verdict = over ? 'page is about past dates'
          : day > latest ? 'too far ahead'
          : checkDateAgainstPage_(day, text, pageDates, today);
        if (verdict !== 'ok') {
          remove[i] = true;
          Logger.log('Removing: ' + day + ' ' + rows[i][ci.name] + ' @ ' + rows[i][ci.venue] + ' (' + verdict + ')');
        }
      });
    });

    const n = Object.keys(remove).length;
    if (!n) { Logger.log('Checked ' + Object.keys(bySource).length + ' pages — every date checks out. Nothing removed.'); return; }
    const stamp = Utilities.formatDate(new Date(), EASTERN, 'yyyy-MM-dd HH.mm.ss');
    sheet.copyTo(ss).setName(stamp + BACKUP_SUFFIX);
    rewriteApproved_(sheet, rows.filter(function (r, i) { return !remove[i]; }));
    Logger.log('Removed ' + n + ' events with dates their page does not list. Backup tab: "' + stamp + BACKUP_SUFFIX + '".');
  } finally {
    lock.releaseLock();
  }
}

// Puts the Approved Events tab back from the most recent backup tab.
function undoTidyUp() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const backups = ss.getSheets()
    .filter(function (s) { return s.getName().slice(-BACKUP_SUFFIX.length) === BACKUP_SUFFIX; })
    .sort(function (a, b) { return b.getName().localeCompare(a.getName()); });
  if (!backups.length) { Logger.log('No backup tab found.'); return; }
  const lock = LockService.getScriptLock();
  lock.waitLock(60 * 1000);
  try {
    const data = backups[0].getDataRange().getDisplayValues();
    rewriteApproved_(getOrCreateApprovedSheet(ss), data.slice(1));
    Logger.log('Restored ' + (data.length - 1) + ' rows from "' + backups[0].getName() + '".');
  } finally {
    lock.releaseLock();
  }
}

// Tag every Approved Events row with its area (and fix towns filed under the
// wrong area) without changing anything else. tidyUpEvents already does this;
// run this on its own only if you add towns to the HUBS list above.
function backfillLocations() {
  const ss   = SpreadsheetApp.getActiveSpreadsheet();
  const lock = LockService.getScriptLock();
  lock.waitLock(60 * 1000);
  try {
    const sheet = getOrCreateApprovedSheet(ss);
    const data  = sheet.getDataRange().getDisplayValues();
    if (data.length < 2) return;
    const ci   = approvedCols_(data[0]);
    const rows = data.slice(1);
    const res  = resolveAreas_(rows, ci);
    sheet.getRange(2, ci.loc + 1, rows.length, 1).setValues(rows.map(function (r) { return [r[ci.loc]]; }));
    sheet.getRange(2, ci.town + 1, rows.length, 1).setValues(rows.map(function (r) { return [r[ci.town]]; }));
    Logger.log('Areas filled in for ' + res.tagged + ' rows; ' + res.townFixed + ' towns corrected.');
  } finally {
    lock.releaseLock();
  }
}

// ── Re-scan policy helpers ──────────────────────────────────────────────────
// classifyRescans(): set the policy for EXISTING rows without calling Claude —
// image/notes-only → 'no' (static), URL rows → 'yes' (active). Run once now so
// the next weekly skips static sources. Safe to re-run.
function classifyRescans() {
  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const rawSheet = getRawSheet(ss);
  ensureRawColumn(rawSheet, 'Rescan');
  const data     = rawSheet.getDataRange().getValues();
  const h        = data[0];
  const urlCol   = findCol(h, 'url', 'link');
  const imgCol   = findCol(h, 'upload image', 'image instead', 'image', 'photo', 'picture', 'file upload');
  const notesCol = findCol(h, 'notes');
  const rescanCol = findCol(h, 'rescan');
  const stat = { yes: 0, no: 0 };
  for (let row = 1; row < data.length; row++) {
    const url   = urlCol   !== -1 ? (data[row][urlCol]   || '').toString().trim() : '';
    const img   = imgCol   !== -1 ? (data[row][imgCol]   || '').toString().trim() : '';
    const notes = notesCol !== -1 ? (data[row][notesCol] || '').toString().trim() : '';
    if (!url && !img && !notes) continue;
    const v = url ? 'yes' : 'no';
    rawSheet.getRange(row + 1, rescanCol + 1).setValue(v);
    stat[v]++;
  }
  Logger.log('classifyRescans → ' + JSON.stringify(stat));
}

// reactivateRescans(): wake up dormant URL sources (set 'no' → 'yes'). Leaves
// image/notes rows static. Run if you want everything re-checked again.
function reactivateRescans() {
  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const rawSheet = getRawSheet(ss);
  ensureRawColumn(rawSheet, 'Rescan');
  const data     = rawSheet.getDataRange().getValues();
  const urlCol    = findCol(data[0], 'url', 'link');
  const rescanCol = findCol(data[0], 'rescan');
  let n = 0;
  for (let row = 1; row < data.length; row++) {
    const url = urlCol !== -1 ? (data[row][urlCol] || '').toString().trim() : '';
    const cur = (data[row][rescanCol] || '').toString().trim().toLowerCase();
    if (url && cur === 'no') { rawSheet.getRange(row + 1, rescanCol + 1).setValue('yes'); n++; }
  }
  Logger.log('Reactivated ' + n + ' dormant URL sources.');
}

/**
 * Run this ONCE manually after adding image support.
 * Touching DriveApp forces Google to show the Drive permission consent screen.
 * Triggers (form-submit, weekly) can't prompt for new permissions on their own,
 * so you must approve the Drive scope here first.
 */
function authorizeDrive() {
  const root = DriveApp.getRootFolder();
  Logger.log('✓ Drive access authorized. Root folder: ' + root.getName());
  Logger.log('You can now process image submissions. Run resetErrors() then runNow().');
}
function resetAll()    { _resetRows(() => true); }

function _resetRows(predicate) {
  const ss           = SpreadsheetApp.getActiveSpreadsheet();
  const rawSheet     = getRawSheet(ss);
  const processedCol = getOrAddProcessedCol(rawSheet);
  const data         = rawSheet.getDataRange().getValues();
  let cleared = 0;
  for (let row = 1; row < data.length; row++) {
    const status = (data[row][processedCol - 1] || '').toString().trim();
    if (status && predicate(status)) {
      rawSheet.getRange(row + 1, processedCol).setValue('');
      cleared++;
    }
  }
  Logger.log('Cleared ' + cleared + ' rows. Run runNow() to re-process.');
}

// ═══════════════════════════════════════════════════════════════════════════
// DEBUG HELPERS
// ═══════════════════════════════════════════════════════════════════════════

function debugFetch(url) {
  url = url || 'https://www.borealiscoffee.com/events/';
  Logger.log('=== debugFetch: ' + url + ' ===');
  const jina   = fetchViaJina(url);
  Logger.log('Jina: ' + (jina ? jina.length + ' chars' : 'null'));
  if (jina) Logger.log(jina.substring(0, 800));
  const wp     = fetchViaWordPressRest(url);
  Logger.log('WP REST: ' + (wp ? wp.length + ' chars' : 'null'));
  const direct = fetchViaDirect(url);
  Logger.log('Direct: ' + (direct ? direct.length + ' chars' : 'null'));
  if (direct) Logger.log(direct.substring(0, 1500));
  const text   = jina || wp || direct || '';
  const chunks = extractEventChunks(text);
  Logger.log('Event chunks: ' + chunks.length);
  chunks.slice(0, 5).forEach((c, i) => Logger.log('  ' + (i+1) + ': ' + c));
  Logger.log('Looks like event page: ' + looksLikeEventPage(text));
}

function debugBorealis() { debugFetch('https://www.borealiscoffee.com/events/'); }

function debugClaude(url) {
  url = url || 'https://www.borealiscoffee.com/events/';
  Logger.log('=== debugClaude: ' + url + ' ===');
  const pageText = fetchPageText(url);
  if (!pageText) { Logger.log('fetchPageText returned null'); return; }
  Logger.log('Page text: ' + pageText.length + ' chars');
  const events = callClaude(pageText, url);
  Logger.log('Events: ' + events.length);
  events.slice(0, 5).forEach((e, i) => Logger.log('  ' + (i+1) + ': ' + JSON.stringify(e)));
}

/** Test image extraction — pass a Drive share URL */
function debugImage(driveUrl) {
  driveUrl = driveUrl || 'https://drive.google.com/file/d/YOUR_FILE_ID/view';
  Logger.log('=== debugImage: ' + driveUrl + ' ===');
  const fileId = extractDriveFileId(driveUrl);
  if (!fileId) { Logger.log('Could not extract file ID'); return; }
  const img = fetchDriveImageAsBase64(fileId);
  if (!img) { Logger.log('Could not fetch image'); return; }
  Logger.log('Image loaded: ' + img.mimeType + ', base64 length: ' + img.base64.length);
  const events = callClaudeWithImage(img.base64, img.mimeType, 'Test image');
  Logger.log('Events found: ' + events.length);
  events.forEach((e, i) => Logger.log('  ' + (i+1) + ': ' + JSON.stringify(e)));
}
