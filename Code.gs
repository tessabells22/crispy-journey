/* ============================================================
   NPD QA AXO Tracker — Google Apps Script backend
   ------------------------------------------------------------
   Container-bound to its OWN Google Sheet (Extensions > Apps Script).
   Fully separate from the NPD QA Endorsement Tracker.

   Data (tabs are created on first use):
     • AXOs     — one row per AXO, fed from #axo-assignments
     • Updates  — one row per QA update on an AXO (history kept)
     • QAs      — the QA name list for the "Who are you?" picker

   Ingestion (through Parser.gs → upsertAxos_):
     • syncSlack()    — time trigger, Slack conversations.history

   Script Properties (Project Settings > Script Properties):
     • SLACK_USER_TOKEN   xoxp-… user token (scopes: groups:history,
                          optional users:read to show names not IDs)
     • SLACK_CHANNEL_ID   ID of #axo-assignments (starts with C or G)
     • SLACK_REPLY_WINDOW_DAYS  days to re-scan for late assignee
                          replies (default 3)
     • SLACK_LAST_TS      auto-managed; clear it to re-scan
   ============================================================ */

var BUILD = '2026-12-03.1';
var TZ = 'Asia/Manila';

var AXO_SHEET = 'AXOs';
var AXO_HEADERS = ['AxoNumber', 'Title', 'Priority', 'Link', 'AdditionalInfo', 'RaisedBy',
  'DueDate', 'DueDateRaw', 'Client', 'TicketNumber', 'DevAssignees', 'Source', 'SlackTs',
  'PostedAt', 'State', 'ClosedAt', 'CreatedAt', 'UpdatedAt'];

var UPDATE_SHEET = 'Updates';
var UPDATE_HEADERS = ['Id', 'AxoNumber', 'QA', 'ShiftDate', 'Shift', 'Status', 'Notes',
  'Files', 'CreatedAt', 'UpdatedAt'];

var QA_SHEET = 'QAs';
var QA_HEADERS = ['Name', 'Active', 'Shift'];

var SHIFTS = ['Day', 'Mid', 'Night'];
var STATUSES = ['Not Tested', 'In Progress', 'Passed - Initial', 'Passed - Develop/Deployment',
  'Failed - Initial', 'Failed - Develop/Deployment', 'Needs Monitoring', 'Urgent/High Prio', 'Blocked'];
/* Which status closes an AXO lives in closesAxo() in Parser.gs:
   Passed - Develop/Deployment for all, Passed - Initial for [Backend]. Reopen undoes it. */

/* ============================================================
   WEB APP
   ============================================================ */
function doGet() {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle('NPD QA AXO Tracker')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function include(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

/* Adds an "AXO Tracker" menu to the bound Sheet for the one-time setup steps. */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('AXO Tracker')
    .addItem('Set up tabs', 'setupSheets')
    .addItem('Test Slack connection', 'testSlackConnection')
    .addItem('Import last 30 days from Slack', 'backfillSlack')
    .addItem('Start auto-sync (every 3 min)', 'setupSlackSync')
    .addItem('Sync now', 'syncSlack')
    .addToUi();
}

/* Creates the AXOs, Updates and QAs tabs. Safe to re-run. */
function setupSheets() {
  sheet_(AXO_SHEET, AXO_HEADERS);
  sheet_(UPDATE_SHEET, UPDATE_HEADERS);
  sheet_(QA_SHEET, QA_HEADERS);
}

/* ============================================================
   SHEETS
   ============================================================ */
function sheet_(name, headers) {
  var ss = SpreadsheetApp.getActive();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    // Plain text everywhere so AXO numbers, dates and ticket IDs are never coerced.
    sh.getRange(1, 1, sh.getMaxRows(), headers.length).setNumberFormat('@');
  }
  var first = sh.getRange(1, 1, 1, headers.length).getValues()[0];
  if (first.join('|') !== headers.join('|') && (sh.getLastRow() === 0 || !first[0])) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function readRows_(name, headers) {
  var sh = sheet_(name, headers);
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, headers.length).getValues().map(function (row, i) {
    var o = { _row: i + 2 };
    headers.forEach(function (h, j) {
      var v = row[j];
      // Timestamp columns (…At) keep their time; date columns become YYYY-MM-DD.
      if (Object.prototype.toString.call(v) === '[object Date]') v = /At$/.test(h) ? v.toISOString() : Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
      o[h] = v === null || v === undefined ? '' : String(v);
    });
    return o;
  });
}

function rowValues_(obj, headers) {
  return headers.map(function (h) { return obj[h] == null ? '' : obj[h]; });
}

function nowIso_() { return new Date().toISOString(); }

/* ---------- AXO model <-> row ---------- */
function axoFromRow_(r) {
  var devs = [];
  try { devs = JSON.parse(r.DevAssignees || '[]'); } catch (e) { devs = r.DevAssignees ? [r.DevAssignees] : []; }
  return {
    axoNumber: r.AxoNumber, title: r.Title, priority: r.Priority, link: r.Link,
    additionalInfo: r.AdditionalInfo, raisedBy: r.RaisedBy, dueDate: r.DueDate,
    dueDateRaw: r.DueDateRaw, client: r.Client, ticketNumber: r.TicketNumber,
    devAssignees: devs, source: r.Source, slackTs: r.SlackTs, postedAt: r.PostedAt,
    state: r.State || 'Active', closedAt: r.ClosedAt, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt
  };
}

function axoToRow_(a) {
  return {
    AxoNumber: a.axoNumber, Title: a.title, Priority: a.priority, Link: a.link,
    AdditionalInfo: a.additionalInfo, RaisedBy: a.raisedBy, DueDate: a.dueDate,
    DueDateRaw: a.dueDateRaw, Client: a.client, TicketNumber: a.ticketNumber,
    DevAssignees: JSON.stringify(a.devAssignees || []), Source: a.source, SlackTs: a.slackTs,
    PostedAt: a.postedAt, State: a.state || 'Active', ClosedAt: a.closedAt || '',
    CreatedAt: a.createdAt, UpdatedAt: a.updatedAt
  };
}

/* Insert new AXOs and merge into existing ones, de-duped by AXO number.
   QA-owned fields (State, ClosedAt) are never touched by ingestion.
   Returns { added: [...numbers], updated: [...numbers] }. */
function upsertAxos_(incoming, source) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sh = sheet_(AXO_SHEET, AXO_HEADERS);
    var rows = readRows_(AXO_SHEET, AXO_HEADERS);
    var byNum = {};
    rows.forEach(function (r) { byNum[r.AxoNumber] = r; });
    var added = [], updated = [], appends = [];
    var now = nowIso_();

    incoming.forEach(function (inc) {
      if (!inc || !inc.axoNumber) return;
      var existingRow = byNum[inc.axoNumber];
      if (existingRow) {
        var before = axoFromRow_(existingRow);
        var merged = mergeAxo(before, inc);
        merged.state = before.state; merged.closedAt = before.closedAt;
        merged.source = before.source; merged.createdAt = before.createdAt;
        merged.slackTs = before.slackTs || inc.slackTs || '';
        merged.postedAt = before.postedAt || inc.postedAt || '';
        if (JSON.stringify(axoToRow_(merged)) === JSON.stringify(axoToRow_(before))) return;
        merged.updatedAt = now;
        sh.getRange(existingRow._row, 1, 1, AXO_HEADERS.length)
          .setValues([rowValues_(axoToRow_(merged), AXO_HEADERS)]);
        byNum[inc.axoNumber] = Object.assign({ _row: existingRow._row }, axoToRow_(merged));
        updated.push(inc.axoNumber);
      } else {
        var fresh = mergeAxo({}, inc);
        fresh.source = source; fresh.state = 'Active';
        fresh.createdAt = now; fresh.updatedAt = now;
        var row = axoToRow_(fresh);
        byNum[inc.axoNumber] = row; // de-dupe within this batch too
        appends.push(row);
        added.push(inc.axoNumber);
      }
    });

    if (appends.length) {
      var start = sh.getLastRow() + 1;
      sh.getRange(start, 1, appends.length, AXO_HEADERS.length)
        .setNumberFormat('@')
        .setValues(appends.map(function (r) { return rowValues_(r, AXO_HEADERS); }));
      appends.forEach(function (r, i) { r._row = start + i; });
    }
    return { added: added, updated: updated };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================
   SLACK SYNC (user token, read-only)
   ============================================================ */
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k) || ''; }
function setProp_(k, v) { PropertiesService.getScriptProperties().setProperty(k, String(v)); }

function slackApi_(method, params) {
  var token = prop_('SLACK_USER_TOKEN');
  if (!token) throw new Error('SLACK_USER_TOKEN is not set in Script Properties.');
  var qs = Object.keys(params || {}).filter(function (k) { return params[k] != null && params[k] !== ''; }).map(function (k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
  }).join('&');
  for (var attempt = 0; attempt < 3; attempt++) {
    var res = UrlFetchApp.fetch('https://slack.com/api/' + method + (qs ? '?' + qs : ''), {
      method: 'get', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token }
    });
    if (res.getResponseCode() === 429) {
      var wait = Number(res.getHeaders()['Retry-After'] || 5);
      Utilities.sleep(Math.min(wait, 30) * 1000);
      continue;
    }
    var body = JSON.parse(res.getContentText() || '{}');
    if (!body.ok) throw new Error('Slack ' + method + ' failed: ' + (body.error || res.getResponseCode()));
    return body;
  }
  throw new Error('Slack ' + method + ' kept rate-limiting; will retry next run.');
}

/* Map Slack user IDs to display names. Needs users:read; without it
   IDs stay as-is and nothing breaks. Cached for 6 hours. */
function userNames_(ids) {
  var cache = CacheService.getScriptCache();
  var out = {};
  ids.forEach(function (id) {
    if (!id || out[id]) return;
    var hit = cache.get('u:' + id);
    if (hit) { out[id] = hit; return; }
    try {
      var u = slackApi_('users.info', { user: id }).user || {};
      var name = (u.profile && (u.profile.display_name || u.profile.real_name)) || u.real_name || u.name || id;
      out[id] = name;
      cache.put('u:' + id, name, 21600);
    } catch (e) {
      out[id] = id;
    }
  });
  return out;
}

function mentionIds_(text) {
  var ids = [], m, re = /<@([A-Z0-9]+)(?:\|[^>]*)?>/g;
  while ((m = re.exec(String(text || '')))) ids.push(m[1]);
  return ids;
}

function messageText_(msg) {
  var t = msg.text || '';
  var b = msg.blocks ? blocksToText(msg.blocks) : '';
  // Prefer whichever version actually parses; workflow posts sometimes put a
  // short fallback in `text` and the real content in blocks.
  if (parseAxoPost(t)) return t;
  if (b && parseAxoPost(b)) return b;
  return t || b;
}

function tsToIso_(ts) { return new Date(Number(ts) * 1000).toISOString(); }

/* Fetch posts since `oldestTs`, parse them, pull assignee replies, upsert. */
function syncSince_(oldestTs, opts) {
  opts = opts || {};
  var channel = prop_('SLACK_CHANNEL_ID');
  if (!channel) throw new Error('SLACK_CHANNEL_ID is not set in Script Properties.');

  var messages = [], cursor = '';
  do {
    var page = slackApi_('conversations.history', {
      channel: channel, oldest: String(oldestTs), latest: opts.latest ? String(opts.latest) : undefined, limit: 200, cursor: cursor
    });
    messages = messages.concat(page.messages || []);
    cursor = (page.response_metadata && page.response_metadata.next_cursor) || '';
  } while (cursor);

  var parsed = [], maxTs = Number(prop_('SLACK_LAST_TS') || 0);
  messages.forEach(function (msg) {
    if (msg.subtype === 'channel_join' || msg.subtype === 'channel_leave') return;
    if (Number(msg.ts) > maxTs) maxTs = Number(msg.ts);
    var text = messageText_(msg);
    var ids = mentionIds_(text);
    var replies = [];
    if (msg.reply_count && !opts.noReplies) {
      try {
        replies = (slackApi_('conversations.replies', { channel: channel, ts: msg.ts, limit: 100 }).messages || [])
          .filter(function (r) { return r.ts !== msg.ts; })
          .map(function (r) { return r.text || (r.blocks ? blocksToText(r.blocks) : ''); });
      } catch (e) { console.warn('replies failed for ' + msg.ts + ': ' + e.message); }
      replies.forEach(function (r) { ids = ids.concat(mentionIds_(r)); });
    }
    var names = ids.length ? userNames_(ids) : {};
    var axo = parseAxoPost(text, names);
    if (!axo) return;
    replies.forEach(function (r) {
      parseAssignments(r, names).forEach(function (a) {
        if (a.axoNumber === axo.axoNumber && axo.devAssignees.indexOf(a.assignee) < 0) axo.devAssignees.push(a.assignee);
      });
    });
    axo.slackTs = msg.ts;
    axo.postedAt = tsToIso_(msg.ts);
    parsed.push(axo);
  });

  // Oldest first so the earliest post for an AXO number is the one recorded.
  parsed.sort(function (a, b) { return Number(a.slackTs) - Number(b.slackTs); });
  var result = upsertAxos_(parsed, 'slack');
  if (maxTs) setProp_('SLACK_LAST_TS', maxTs);
  setProp_('SLACK_LAST_SYNC', JSON.stringify({
    at: nowIso_(), scanned: messages.length, parsed: parsed.length,
    added: result.added.length, updated: result.updated.length
  }));
  return result;
}

/* Workspace URL (e.g. https://acme.slack.com/), cached from auth.test so the
   web app can link each AXO to its Slack post. '' when Slack isn't set up. */
function slackTeamUrl_() {
  var url = prop_('SLACK_TEAM_URL');
  if (url || !prop_('SLACK_USER_TOKEN')) return url || '';
  try { url = slackApi_('auth.test', {}).url || ''; } catch (e) { return ''; }
  if (url) setProp_('SLACK_TEAM_URL', url);
  return url;
}

/* ---------- new-AXO notifications ----------
   Posts each newly added AXO to the QA channel. Uses SLACK_NOTIFY_WEBHOOK (an
   Incoming Webhook for #endorsement-npd-qa) when set; otherwise
   chat.postMessage to SLACK_NOTIFY_CHANNEL with the user token, which needs
   the chat:write scope. Off when neither is set. Only posts AXOs whose Slack
   post is under a day old, and at most NOTIFY_MAX per run, so a backfill or a
   re-scan never floods the channel. */
var NOTIFY_MAX = 8;

function slackEsc_(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function newAxoMessage_(a, trackerUrl, threadUrl) {
  var head = ':new: *New AXO ' + slackEsc_(a.AxoNumber) + '*' + (a.Priority ? ' · ' + slackEsc_(String(a.Priority).split(/[\s(]/)[0].toUpperCase()) : '');
  var facts = [];
  if (a.DueDate || a.DueDateRaw) facts.push('Due ' + slackEsc_(a.DueDate || a.DueDateRaw));
  if (a.Client) facts.push('Client ' + slackEsc_(a.Client));
  if (a.RaisedBy) facts.push('Raised by ' + slackEsc_(a.RaisedBy));
  var links = [];
  if (trackerUrl) links.push('<' + trackerUrl + '|Open the tracker>');
  if (threadUrl) links.push('<' + threadUrl + '|Slack thread>');
  if (/^https?:\/\//.test(String(a.Link || ''))) links.push('<' + a.Link + '|Axosoft>');
  return [head, slackEsc_(a.Title || ''), facts.join(' · '), links.join(' · ')].filter(Boolean).join('\n');
}

function notifyNewAxos_(numbers) {
  var hook = prop_('SLACK_NOTIFY_WEBHOOK'), channel = prop_('SLACK_NOTIFY_CHANNEL');
  if (!numbers || !numbers.length || (!hook && !channel)) return 0;
  var want = {}; numbers.forEach(function (n) { want[n] = true; });
  var dayAgo = new Date(Date.now() - 864e5).toISOString();
  var rows = readRows_(AXO_SHEET, AXO_HEADERS).filter(function (r) {
    return want[r.AxoNumber] && String(r.PostedAt || r.CreatedAt) >= dayAgo;
  });
  if (!rows.length) return 0;
  var trackerUrl = '';
  try { trackerUrl = ScriptApp.getService().getUrl() || ''; } catch (e) {}
  var team = slackTeamUrl_(), src = prop_('SLACK_CHANNEL_ID');
  var texts = rows.slice(0, NOTIFY_MAX).map(function (r) {
    var thread = team && src && /^\d+\.\d+$/.test(String(r.SlackTs)) ? team.replace(/\/?$/, '/') + 'archives/' + src + '/p' + String(r.SlackTs).replace('.', '') : '';
    return newAxoMessage_(r, trackerUrl, thread);
  });
  if (rows.length > NOTIFY_MAX) texts.push('…and ' + (rows.length - NOTIFY_MAX) + ' more new AXOs.' + (trackerUrl ? ' <' + trackerUrl + '|Open the tracker>' : ''));
  var sent = 0;
  texts.forEach(function (text) {
    try {
      if (hook) {
        var res = UrlFetchApp.fetch(hook, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ text: text }), muteHttpExceptions: true });
        if (res.getResponseCode() >= 300) throw new Error('webhook ' + res.getResponseCode() + ' ' + res.getContentText());
      } else {
        var r = JSON.parse(UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
          method: 'post', contentType: 'application/json; charset=utf-8', muteHttpExceptions: true,
          headers: { Authorization: 'Bearer ' + prop_('SLACK_USER_TOKEN') },
          payload: JSON.stringify({ channel: channel, text: text, unfurl_links: false })
        }).getContentText());
        if (!r.ok) throw new Error(r.error);
      }
      sent++;
    } catch (e) {
      setProp_('SLACK_NOTIFY_ERROR', JSON.stringify({ at: nowIso_(), error: e.message }));
      console.warn('notify failed: ' + e.message);
    }
  });
  return sent;
}

/* Run from the editor to post one test message for the newest AXO. */
function testNewAxoNotification() {
  var rows = readRows_(AXO_SHEET, AXO_HEADERS);
  if (!rows.length) throw new Error('No AXOs yet.');
  rows.sort(function (a, b) { return String(b.PostedAt || b.CreatedAt).localeCompare(String(a.PostedAt || a.CreatedAt)); });
  var r = rows[0];
  var trackerUrl = ''; try { trackerUrl = ScriptApp.getService().getUrl() || ''; } catch (e) {}
  var text = '(test) ' + newAxoMessage_(r, trackerUrl, '');
  var hook = prop_('SLACK_NOTIFY_WEBHOOK'), channel = prop_('SLACK_NOTIFY_CHANNEL');
  if (!hook && !channel) throw new Error('Set SLACK_NOTIFY_WEBHOOK (or SLACK_NOTIFY_CHANNEL) in Script Properties first.');
  if (hook) {
    var res = UrlFetchApp.fetch(hook, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ text: text }), muteHttpExceptions: true });
    console.log('Webhook answered ' + res.getResponseCode() + ' ' + res.getContentText());
  } else {
    console.log(UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
      method: 'post', contentType: 'application/json; charset=utf-8', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + prop_('SLACK_USER_TOKEN') }, payload: JSON.stringify({ channel: channel, text: text })
    }).getContentText());
  }
}

/* ---------- shift handover to Slack ----------
   "Post to Slack" on the Shift handover page. The message is built here from
   the sheet (never from text the page sends), so the button can only ever post
   tracker data. Same rules as the handover page: an AXO counts as still open
   when it is not closed and its latest update in that shift is not a pass. */
var HANDOVER_MAX = 30;
var HANDOVER_OPEN = ['Blocked', 'Urgent/High Prio', 'Failed - Initial', 'Failed - Develop/Deployment',
  'Needs Monitoring', 'In Progress', 'Not Tested'];
var HANDOVER_ORDER = ['Urgent/High Prio', 'Blocked', 'Failed - Develop/Deployment', 'Failed - Initial', '', 'Not Tested',
  'In Progress', 'Needs Monitoring', 'Passed - Initial', 'Passed - Develop/Deployment'];

function fmtDay_(iso, withYear) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return String(iso || '');
  var m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var p = iso.split('-');
  return m[Number(p[1]) - 1] + ' ' + Number(p[2]) + (withYear ? ', ' + p[0] : '');
}

function handoverMessage_(date, shift) {
  date = String(date || '').trim(); shift = String(shift || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || SHIFTS.indexOf(shift) < 0) throw new Error('Pick a shift first.');
  var axos = {}; readRows_(AXO_SHEET, AXO_HEADERS).forEach(function (r) { axos[r.AxoNumber] = r; });
  var byAxo = {};
  readRows_(UPDATE_SHEET, UPDATE_HEADERS).map(updateFromRow_).forEach(function (u) {
    if (axos[u.axoNumber]) (byAxo[u.axoNumber] = byAxo[u.axoNumber] || []).push(u);
  });
  var rows = [], qas = {};
  Object.keys(byAxo).forEach(function (num) {
    // Newest first; reversed so that ties on createdAt favour the later sheet row.
    var ups = byAxo[num].filter(function (u) { return u.shiftDate === date && u.shift === shift; }).reverse();
    if (!ups.length) return;
    ups.sort(function (x, y) { return String(y.createdAt).localeCompare(String(x.createdAt)); });
    ups.forEach(function (u) { if (u.qa) qas[u.qa] = 1; });
    var a = axos[num], last = ups[0];
    if (String(a.State) === 'Closed' || HANDOVER_OPEN.indexOf(last.status) < 0) { rows.push(null); return; }
    var latest = latestUpdate(byAxo[num].slice().reverse()) || last;
    var noted = ups.filter(function (u) { return String(u.notes || '').trim(); })[0];
    var rank = HANDOVER_ORDER.indexOf(latest.status);
    rows.push({ a: a, status: latest.status, note: noted, rank: rank < 0 ? 5 : rank });
  });
  var updated = rows.length, open = rows.filter(Boolean);
  open.sort(function (x, y) { return x.rank - y.rank || Number(y.a.AxoNumber) - Number(x.a.AxoNumber); });
  var today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  var trackerUrl = ''; try { trackerUrl = ScriptApp.getService().getUrl() || ''; } catch (e) {}
  var nq = Object.keys(qas).length;
  var lines = [':arrows_counterclockwise: *Shift handover, ' + shift + ' shift ' + fmtDay_(date, true) + '*'];
  if (!updated) lines.push('No AXO updates were logged for this shift.');
  else lines.push(open.length
    ? '*' + open.length + ' AXO' + (open.length === 1 ? '' : 's') + ' still open*, please pick ' + (open.length === 1 ? 'it' : 'these') + ' up. (' + updated + ' AXO' + (updated === 1 ? '' : 's') + ' updated by ' + nq + ' QA' + (nq === 1 ? '' : 's') + ')'
    : 'Nothing left open. ' + updated + ' AXO' + (updated === 1 ? '' : 's') + ' updated by ' + nq + ' QA' + (nq === 1 ? '' : 's') + ', all passed or closed.');
  open.slice(0, HANDOVER_MAX).forEach(function (r) {
    var a = r.a, link = /^https?:\/\//.test(String(a.Link || '')) ? String(a.Link) : '';
    var num = link ? '<' + link + '|' + slackEsc_(a.AxoNumber) + '>' : slackEsc_(a.AxoNumber);
    var type = String(a.Priority || '').trim().split(/[\s(]/)[0].toUpperCase();
    var due = a.DueDate ? 'Due ' + fmtDay_(a.DueDate) : a.DueDateRaw ? 'Due ' + a.DueDateRaw : '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(a.DueDate)) && a.DueDate <= today)
      due = a.DueDate === today ? 'Due today' : due + ' (' + Math.round((new Date(today) - new Date(a.DueDate)) / 864e5) + 'd overdue)';
    lines.push('');
    lines.push('• *' + num + '*' + [type, r.status, due].filter(Boolean).map(function (s) { return ' · ' + slackEsc_(s); }).join(''));
    lines.push('      ' + slackEsc_(a.Title || '(no title)'));
    if (r.note) {
      var n = String(r.note.notes).replace(/\s+/g, ' ').trim();
      if (n.length > 280) n = n.slice(0, 277) + '…';
      lines.push('      _' + slackEsc_(r.note.qa) + ':_ ' + slackEsc_(n));
    }
  });
  if (open.length > HANDOVER_MAX) lines.push('', '…and ' + (open.length - HANDOVER_MAX) + ' more in the tracker.');
  if (trackerUrl) lines.push('', '<' + trackerUrl + '|Open the tracker> and go to Shift handover for full notes.');
  return { text: lines.join('\n'), open: open.length, updated: updated };
}

function postToQaChannel_(text) {
  var hook = prop_('SLACK_NOTIFY_WEBHOOK'), channel = prop_('SLACK_NOTIFY_CHANNEL');
  if (hook) {
    var res = UrlFetchApp.fetch(hook, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ text: text, unfurl_links: false }), muteHttpExceptions: true });
    var code = res.getResponseCode();
    if (code < 300) return;
    var body = String(res.getContentText() || '').slice(0, 120);
    if (code === 404 || /no_service|invalid_token|channel_not_found|channel_is_archived/.test(body))
      throw new Error('Slack refused the webhook (' + body + '). In api.slack.com/apps > NPD QA Tracker > Incoming Webhooks, add a new webhook for #endorsement-npd-qa and paste it into Script Properties as SLACK_NOTIFY_WEBHOOK.');
    throw new Error('Slack answered ' + code + ' ' + body);
  }
  if (!channel) throw new Error('Posting to Slack is not set up. Add SLACK_NOTIFY_WEBHOOK (an Incoming Webhook for #endorsement-npd-qa) in Script Properties.');
  var r = JSON.parse(UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
    method: 'post', contentType: 'application/json; charset=utf-8', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + prop_('SLACK_USER_TOKEN') },
    payload: JSON.stringify({ channel: channel, text: text, unfurl_links: false })
  }).getContentText());
  if (r.ok) return;
  if (r.error === 'missing_scope') throw new Error('The Slack token cannot post. In api.slack.com/apps > NPD QA Tracker > OAuth & Permissions, add chat:write under User Token Scopes, reinstall the app, and paste the new token into SLACK_USER_TOKEN.');
  if (r.error === 'channel_not_found' || r.error === 'not_in_channel') throw new Error('The Slack token cannot see the channel in SLACK_NOTIFY_CHANNEL. Check the channel ID and that the token owner is a member.');
  throw new Error('Slack error: ' + r.error);
}

function handoverKey_(date, shift) { return 'HANDOVER_POSTED_' + date + '_' + shift; }

/* Preview for the confirm dialog, plus who already posted this shift, if anyone. */
function apiHandoverPreview(date, shift) {
  var m = handoverMessage_(date, shift), prev = null;
  try { prev = JSON.parse(prop_(handoverKey_(date, shift)) || 'null'); } catch (e) {}
  m.posted = prev;
  return m;
}

function apiPostHandover(date, shift, qa) {
  qa = String(qa || '').trim();
  if (!qa) throw new Error('Pick your name first.');
  var m = handoverMessage_(date, shift);
  postToQaChannel_(m.text + '\n\n_Posted by ' + slackEsc_(qa) + ' from the tracker_');
  var rec = { by: qa, at: nowIso_() };
  setProp_(handoverKey_(date, shift), JSON.stringify(rec));
  return rec;
}

/* Time-trigger entry point. Re-scans a short window so dev-assignee thread
   replies that arrive after the post are still picked up. */
function syncSlack() {
  // Apps Script timers only run every 1/5/10/15/30 min, so the trigger fires
  // every minute and this skips until SYNC_EVERY_MIN (default 3) has passed.
  if (!syncDue_()) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // a previous run is still going
  lock.releaseLock();
  try {
    var windowDays = Number(prop_('SLACK_REPLY_WINDOW_DAYS') || 3);
    var last = Number(prop_('SLACK_LAST_TS') || 0);
    var oldest = last ? last - windowDays * 86400 : Date.now() / 1000 - windowDays * 86400;
    var r = syncSince_(oldest);
    notifyNewAxos_(r.added);
    console.log('syncSlack: added ' + r.added.join(',') + ' updated ' + r.updated.join(','));
  } catch (e) {
    setProp_('SLACK_LAST_ERROR', JSON.stringify({ at: nowIso_(), error: e.message }));
    console.error('syncSlack: ' + e.message);
  }
}

function syncDue_() {
  var every = Number(prop_('SYNC_EVERY_MIN') || 3);
  var last = {};
  try { last = JSON.parse(prop_('SLACK_LAST_SYNC') || '{}'); } catch (e) {}
  if (!last.at) return true;
  // 20 s of slack so a run that lands a few seconds early isn't pushed a whole minute.
  return Date.now() - new Date(last.at).getTime() >= every * 60000 - 20000;
}

/* Run once from the editor to import history. Default 30 days. */
function backfillSlack(days) {
  var d = Number(days) || 30;
  var r = syncSince_(Date.now() / 1000 - d * 86400);
  console.log('backfill ' + d + 'd: added ' + r.added.length + ', updated ' + r.updated.length);
  return r;
}

/* One-time cleanup after a backfill: closes active AXOs with no QA update
   whose due date is before `beforeIso` (default: today in Manila), or every
   such AXO when `all` is true. Reversible with Reopen in the web app. */
function closeImportedAxos(beforeIso, all, createdAfterIso) {
  var cutoff = beforeIso || Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  var touched = {};
  readRows_(UPDATE_SHEET, UPDATE_HEADERS).forEach(function (u) { touched[u.AxoNumber] = true; });
  var sh = sheet_(AXO_SHEET, AXO_HEADERS), now = nowIso_(), n = 0;
  readRows_(AXO_SHEET, AXO_HEADERS).forEach(function (r) {
    if ((r.State || 'Active') !== 'Active' || touched[r.AxoNumber]) return;
    if (createdAfterIso && !(String(r.CreatedAt) > createdAfterIso)) return;
    if (!all && !(r.DueDate && r.DueDate < cutoff)) return;
    sh.getRange(r._row, AXO_HEADERS.indexOf('State') + 1).setValue('Closed');
    sh.getRange(r._row, AXO_HEADERS.indexOf('ClosedAt') + 1).setValue(now);
    sh.getRange(r._row, AXO_HEADERS.indexOf('UpdatedAt') + 1).setValue(now);
    n++;
  });
  console.log('Closed ' + n + ' AXOs' + (all ? '' : ' due before ' + cutoff) + '.');
  return n;
}
function closeAllImportedAxos() { return closeImportedAxos('', true); }

/* One-time sweep for the [Backend] rule: closes every active AXO whose latest
   update already meets closesAxo(). Safe to re-run. */
function closePassedAxos() {
  var byAxo = {};
  readRows_(UPDATE_SHEET, UPDATE_HEADERS).map(updateFromRow_).forEach(function (u) { (byAxo[u.axoNumber] = byAxo[u.axoNumber] || []).push(u); });
  var closed = [];
  readRows_(AXO_SHEET, AXO_HEADERS).forEach(function (r) {
    if ((r.State || 'Active') !== 'Active') return;
    var latest = latestUpdate(byAxo[r.AxoNumber]);
    if (latest && closesAxo(r.Title, latest.status)) { setAxoState_(r.AxoNumber, 'Closed'); closed.push(r.AxoNumber); }
  });
  console.log('Closed ' + closed.length + ' AXOs: ' + closed.join(', '));
  return closed;
}

/* ---------- one-time import from the old Endorsement Tracker ----------
   Reads the old tracker's "Endorsements" sheet (read only: nothing is ever
   written there) and adds each AXO line as an update on the matching AXO
   here. Safe to re-run: updates carry stable "legacy-…" ids. Afterwards each
   touched AXO follows the normal rule: latest status "Passed -
   Develop/Deployment" closes it, anything else keeps it (or puts it back)
   in the active list. AXOs the old tracker has but this one doesn't are
   reported, not created. */
var OLD_TRACKER_SHEET_ID = '1WSI1MeqS421MSfTvh2HewJtBi9HVMKcib4EHJOCu8s0';

function importEndorsementHistory() {
  var src = SpreadsheetApp.openById(prop_('OLD_TRACKER_SHEET_ID') || OLD_TRACKER_SHEET_ID).getSheetByName('Endorsements');
  if (!src) throw new Error('No "Endorsements" tab in the old tracker sheet.');
  var values = src.getDataRange().getValues().slice(1).map(function (row) {
    return row.map(function (v, j) {
      if (Object.prototype.toString.call(v) !== '[object Date]') return v;
      return j === 1 ? Utilities.formatDate(v, TZ, 'yyyy-MM-dd') : v.toISOString();
    });
  });
  var legacy = legacyUpdatesFrom(values);

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var axoRows = readRows_(AXO_SHEET, AXO_HEADERS), known = {};
    axoRows.forEach(function (r) { known[r.AxoNumber] = r; });
    var existing = readRows_(UPDATE_SHEET, UPDATE_HEADERS), have = {};
    existing.forEach(function (r) { have[r.Id] = true; });

    var add = [], missing = {}, touched = {};
    legacy.forEach(function (u) {
      if (have[u.id]) return;
      if (!known[u.axoNumber]) { missing[u.axoNumber] = true; return; }
      if (STATUSES.indexOf(u.status) < 0) u.status = 'In Progress';
      if (SHIFTS.indexOf(u.shift) < 0) u.shift = 'Day';
      add.push(rowValues_(updateToRow_(u.id, u, u.createdAt || nowIso_(), u.updatedAt || u.createdAt || nowIso_()), UPDATE_HEADERS));
      touched[u.axoNumber] = true;
    });
    if (add.length) {
      var sh = sheet_(UPDATE_SHEET, UPDATE_HEADERS);
      sh.getRange(sh.getLastRow() + 1, 1, add.length, UPDATE_HEADERS.length).setNumberFormat('@').setValues(add);
    }

    var all = readRows_(UPDATE_SHEET, UPDATE_HEADERS).map(updateFromRow_), byAxo = {};
    all.forEach(function (u) { (byAxo[u.axoNumber] = byAxo[u.axoNumber] || []).push(u); });
    var closed = [], reopened = [];
    Object.keys(touched).forEach(function (num) {
      var latest = latestUpdate(byAxo[num]);
      var want = latest && closesAxo(known[num].Title, latest.status) ? 'Closed' : 'Active';
      var was = known[num].State || 'Active';
      if (was === want) return;
      setAxoState_(num, want);
      (want === 'Closed' ? closed : reopened).push(num);
    });
  } finally {
    lock.releaseLock();
  }
  var summary = {
    updatesAdded: add.length, axosTouched: Object.keys(touched).length,
    closed: closed.length, reopened: reopened.length, notInTracker: Object.keys(missing).sort()
  };
  console.log('Imported ' + summary.updatesAdded + ' updates on ' + summary.axosTouched + ' AXOs. Closed ' + summary.closed +
    ', reopened ' + summary.reopened + '. Not in this tracker (' + summary.notInTracker.length + '): ' + summary.notInTracker.join(', '));
  return summary;
}

/* Pull older AXOs from Slack so the import above can match them, then close
   the newly added ones that are overdue and have no QA history. */
function backfillForImport() {
  var started = nowIso_(), now = Date.now() / 1000;
  // Only the older stretch the 30-day import didn't cover, and without thread
  // replies: Slack rate-limits those, and one call per post would not finish
  // inside Apps Script's 6-minute limit. Dev assignees on these old AXOs stay blank.
  var lastTs = prop_('SLACK_LAST_TS');
  var r0 = syncSince_(now - Number(prop_('IMPORT_BACKFILL_DAYS') || 75) * 86400, { latest: now - 28 * 86400, noReplies: true });
  if (lastTs) setProp_('SLACK_LAST_TS', lastTs);
  console.log('older backfill: added ' + r0.added.length + ', updated ' + r0.updated.length);
  var r = importEndorsementHistory();
  var n = closeImportedAxos('', false, started);
  console.log('Closed ' + n + ' newly backfilled AXOs that are overdue with no QA history.');
  return r;
}

/* Run once from the editor: installs the syncSlack trigger (fires every
   minute; syncSlack itself waits SYNC_EVERY_MIN, default 3, between syncs). */
function setupSlackSync() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncSlack') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncSlack').timeBased().everyMinutes(1).create();
  console.log('syncSlack trigger installed (syncs every ' + (prop_('SYNC_EVERY_MIN') || 3) + ' minutes).');
}

/* Run once from the editor to check the token and channel. */
function testSlackConnection() {
  var auth = slackApi_('auth.test', {});
  var hist = slackApi_('conversations.history', { channel: prop_('SLACK_CHANNEL_ID'), limit: 5 });
  var parsed = (hist.messages || []).map(function (m) { return parseAxoPost(messageText_(m)); }).filter(Boolean);
  console.log('Token user: ' + auth.user + ' @ ' + auth.team);
  console.log('Read ' + (hist.messages || []).length + ' messages, ' + parsed.length + ' parsed as AXOs.');
  parsed.forEach(function (a) { console.log(JSON.stringify(a)); });
}

/* ============================================================
   WEB APP API (google.script.run)
   ============================================================ */
function activeQas_() {
  return readRows_(QA_SHEET, QA_HEADERS).filter(function (r) { return r.Name && String(r.Active).toLowerCase() !== 'false'; });
}

function apiBootstrap() {
  var sync = {}, err = {};
  try { sync = JSON.parse(prop_('SLACK_LAST_SYNC') || '{}'); } catch (e) {}
  try { err = JSON.parse(prop_('SLACK_LAST_ERROR') || '{}'); } catch (e) {}
  return {
    build: BUILD,
    axos: readRows_(AXO_SHEET, AXO_HEADERS).map(axoFromRow_),
    updates: readRows_(UPDATE_SHEET, UPDATE_HEADERS).map(updateFromRow_),
    qas: activeQas_().map(function (r) { return r.Name; }),
    // Each QA's usual shift (QAs tab, Shift column), used to pre-fill the update form.
    qaShifts: activeQas_().reduce(function (m, r) {
      var sh = String(r.Shift || '').trim().replace(/^./, function (c) { return c.toUpperCase(); });
      if (SHIFTS.indexOf(sh) >= 0) m[r.Name] = sh;
      return m;
    }, {}),
    statuses: STATUSES, shifts: SHIFTS,
    slack: {
      configured: !!(prop_('SLACK_USER_TOKEN') && prop_('SLACK_CHANNEL_ID')), lastSync: sync, lastError: err,
      // Thread link = threadBase + Slack ts without the dot, e.g. …/archives/G123/p1763000000000100
      threadBase: slackTeamUrl_() && prop_('SLACK_CHANNEL_ID') ? slackTeamUrl_().replace(/\/?$/, '/') + 'archives/' + prop_('SLACK_CHANNEL_ID') + '/p' : ''
    }
  };
}

/* Let a QA pull the newest posts now instead of waiting for the trigger. */
function apiSyncNow() {
  if (!prop_('SLACK_USER_TOKEN')) throw new Error('Slack sync is not set up yet.');
  syncSlack();
  return apiBootstrap();
}

/* ---------- updates ---------- */
function updateFromRow_(r) {
  var files = [];
  try { files = JSON.parse(r.Files || '[]'); } catch (e) { files = []; }
  return {
    id: r.Id, axoNumber: r.AxoNumber, qa: r.QA, shiftDate: r.ShiftDate, shift: r.Shift,
    status: r.Status, notes: r.Notes, files: files, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt
  };
}

function cleanUpdate_(u) {
  u = u || {};
  var out = {
    axoNumber: String(u.axoNumber || '').trim(),
    qa: String(u.qa || '').trim(),
    shiftDate: String(u.shiftDate || '').trim(),
    shift: String(u.shift || '').trim(),
    status: String(u.status || '').trim(),
    notes: String(u.notes || '').slice(0, 20000),
    files: (Array.isArray(u.files) ? u.files : []).slice(0, 20).map(function (f) {
      return { name: String((f && f.name) || '').slice(0, 200), url: String((f && f.url) || '').slice(0, 2000) };
    }).filter(function (f) { return /^https?:\/\//i.test(f.url); })
  };
  if (!out.axoNumber) throw new Error('Pick an AXO.');
  if (!out.qa) throw new Error('Pick your name.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out.shiftDate)) throw new Error('Shift date is required.');
  if (SHIFTS.indexOf(out.shift) < 0) throw new Error('Pick a shift.');
  if (STATUSES.indexOf(out.status) < 0) throw new Error('Pick a status.');
  return out;
}

function updateToRow_(id, u, createdAt, updatedAt) {
  return {
    Id: id, AxoNumber: u.axoNumber, QA: u.qa, ShiftDate: u.shiftDate, Shift: u.shift,
    Status: u.status, Notes: u.notes, Files: JSON.stringify(u.files), CreatedAt: createdAt, UpdatedAt: updatedAt
  };
}

function setAxoState_(axoNumber, state) {
  var rows = readRows_(AXO_SHEET, AXO_HEADERS);
  var row = rows.filter(function (r) { return r.AxoNumber === axoNumber; })[0];
  if (!row) throw new Error('AXO ' + axoNumber + ' is not in the tracker.');
  if ((row.State || 'Active') === state) return;
  var sh = sheet_(AXO_SHEET, AXO_HEADERS);
  var now = nowIso_();
  sh.getRange(row._row, AXO_HEADERS.indexOf('State') + 1).setValue(state);
  sh.getRange(row._row, AXO_HEADERS.indexOf('ClosedAt') + 1).setValue(state === 'Closed' ? now : '');
  sh.getRange(row._row, AXO_HEADERS.indexOf('UpdatedAt') + 1).setValue(now);
}

function apiAddUpdate(update) {
  var u = cleanUpdate_(update);
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var axo = readRows_(AXO_SHEET, AXO_HEADERS).filter(function (r) { return r.AxoNumber === u.axoNumber; })[0];
    if (!axo) throw new Error('AXO ' + u.axoNumber + ' is not in the tracker.');
    var sh = sheet_(UPDATE_SHEET, UPDATE_HEADERS);
    var now = nowIso_();
    var id = Utilities.getUuid();
    sh.getRange(sh.getLastRow() + 1, 1, 1, UPDATE_HEADERS.length)
      .setNumberFormat('@')
      .setValues([rowValues_(updateToRow_(id, u, now, now), UPDATE_HEADERS)]);
    if (closesAxo(axo.Title, u.status)) setAxoState_(u.axoNumber, 'Closed');
  } finally {
    lock.releaseLock();
  }
  return apiBootstrap();
}

function apiEditUpdate(id, update) {
  var u = cleanUpdate_(update);
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var row = readRows_(UPDATE_SHEET, UPDATE_HEADERS).filter(function (r) { return r.Id === String(id); })[0];
    if (!row) throw new Error('That update no longer exists.');
    sheet_(UPDATE_SHEET, UPDATE_HEADERS).getRange(row._row, 1, 1, UPDATE_HEADERS.length)
      .setValues([rowValues_(updateToRow_(row.Id, u, row.CreatedAt, nowIso_()), UPDATE_HEADERS)]);
    var axoRow = readRows_(AXO_SHEET, AXO_HEADERS).filter(function (r) { return r.AxoNumber === u.axoNumber; })[0];
    if (axoRow && closesAxo(axoRow.Title, u.status)) setAxoState_(u.axoNumber, 'Closed');
  } finally {
    lock.releaseLock();
  }
  return apiBootstrap();
}

function apiDeleteUpdate(id) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var row = readRows_(UPDATE_SHEET, UPDATE_HEADERS).filter(function (r) { return r.Id === String(id); })[0];
    if (row) sheet_(UPDATE_SHEET, UPDATE_HEADERS).deleteRow(row._row);
  } finally {
    lock.releaseLock();
  }
  return apiBootstrap();
}

function apiSetAxoState(axoNumber, state) {
  if (state !== 'Active' && state !== 'Closed') throw new Error('Bad state.');
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { setAxoState_(String(axoNumber), state); } finally { lock.releaseLock(); }
  return apiBootstrap();
}
