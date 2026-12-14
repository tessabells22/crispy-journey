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

var BUILD = '2026-12-15.2';
var TZ = 'Asia/Manila';

var AXO_SHEET = 'AXOs';
var AXO_HEADERS = ['AxoNumber', 'Title', 'Priority', 'Link', 'AdditionalInfo', 'RaisedBy',
  'DueDate', 'DueDateRaw', 'Client', 'TicketNumber', 'DevAssignees', 'Source', 'SlackTs',
  'PostedAt', 'State', 'ClosedAt', 'CreatedAt', 'UpdatedAt',
  // Ready-for-QA signal (see READY FOR QA below). Readiness is initial|develop|'' .
  'Readiness', 'ReadySystem', 'ReadyAt', 'ReadyTs', 'ReadySource', 'ReadyBy', 'ReadyNote', 'ThreadReplyTs',
  // AssignedQAs: JSON list of QA names an AXO is assigned to ('' = nobody, fall back to who updated it).
  // QaThreadTs: ts of this AXO's parent post in #endorsement-npd-qa; tracker posts reply under it.
  'AssignedQAs', 'QaThreadTs'];

// One row per assign / hand-over, so the history shows who moved an AXO to whom.
var ASSIGN_SHEET = 'Assignments';
var ASSIGN_HEADERS = ['Id', 'AxoNumber', 'By', 'AssignedTo', 'Note', 'CreatedAt'];

var UPDATE_SHEET = 'Updates';
var UPDATE_HEADERS = ['Id', 'AxoNumber', 'QA', 'ShiftDate', 'Shift', 'Status', 'Notes',
  'Files', 'CreatedAt', 'UpdatedAt'];

var QA_SHEET = 'QAs';
// SlackId (U…) is filled in automatically from Slack names like "Glenn - QA"; type one in to override.
var QA_HEADERS = ['Name', 'Active', 'Shift', 'SlackId'];

var SHIFTS = ['Day', 'Mid', 'Night'];
var STATUSES = ['In Progress', 'Passed - Initial', 'Passed - Develop/Deployment',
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
    .addItem('Test deploy channels access', 'testCloudTestingConnection')
    .addItem('Post a sample ready-for-QA message', 'testReadyNotification')
    .addItem('Sync from old Endorsement Tracker now', 'syncOldTracker')
    .addItem('Start old-tracker auto-sync (every 15 min)', 'setupOldTrackerSync')
    .addItem('Catch up QA updates from Slack (30 days)', 'catchUpSlackQaUpdates')
    .addToUi();
}

/* Creates the AXOs, Updates and QAs tabs. Safe to re-run. */
function setupSheets() {
  sheet_(AXO_SHEET, AXO_HEADERS);
  sheet_(UPDATE_SHEET, UPDATE_HEADERS);
  sheet_(QA_SHEET, QA_HEADERS);
  sheet_(ASSIGN_SHEET, ASSIGN_HEADERS);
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
  } else if (first.join('|') !== headers.join('|') && first.every(function (v, i) { return !v || v === headers[i]; })) {
    // Columns added in a later version: label the new trailing headers in place.
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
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
function jsonList_(v) {
  if (!v) return [];
  try { var x = JSON.parse(v); return Array.isArray(x) ? x.map(String) : [String(x)]; } catch (e) { return [String(v)]; }
}

function axoFromRow_(r) {
  var devs = [];
  try { devs = JSON.parse(r.DevAssignees || '[]'); } catch (e) { devs = r.DevAssignees ? [r.DevAssignees] : []; }
  return {
    axoNumber: r.AxoNumber, title: r.Title, priority: r.Priority, link: r.Link,
    additionalInfo: r.AdditionalInfo, raisedBy: r.RaisedBy, dueDate: r.DueDate,
    dueDateRaw: r.DueDateRaw, client: r.Client, ticketNumber: r.TicketNumber,
    devAssignees: devs, source: r.Source, slackTs: r.SlackTs, postedAt: r.PostedAt,
    state: r.State || 'Active', closedAt: r.ClosedAt, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt,
    readiness: r.Readiness || '', readySystem: r.ReadySystem || '', readyAt: r.ReadyAt || '', readyTs: r.ReadyTs || '',
    readySource: r.ReadySource || '', readyBy: r.ReadyBy || '', readyNote: r.ReadyNote || '', threadReplyTs: r.ThreadReplyTs || '',
    assignedQas: jsonList_(r.AssignedQAs), qaThreadTs: r.QaThreadTs || ''
  };
}

function axoToRow_(a) {
  return {
    AxoNumber: a.axoNumber, Title: a.title, Priority: a.priority, Link: a.link,
    AdditionalInfo: a.additionalInfo, RaisedBy: a.raisedBy, DueDate: a.dueDate,
    DueDateRaw: a.dueDateRaw, Client: a.client, TicketNumber: a.ticketNumber,
    DevAssignees: JSON.stringify(a.devAssignees || []), Source: a.source, SlackTs: a.slackTs,
    PostedAt: a.postedAt, State: a.state || 'Active', ClosedAt: a.closedAt || '',
    CreatedAt: a.createdAt, UpdatedAt: a.updatedAt,
    Readiness: a.readiness || '', ReadySystem: a.readySystem || '', ReadyAt: a.readyAt || '', ReadyTs: a.readyTs || '',
    ReadySource: a.readySource || '', ReadyBy: a.readyBy || '', ReadyNote: a.readyNote || '', ThreadReplyTs: a.threadReplyTs || '',
    AssignedQAs: a.assignedQas && a.assignedQas.length ? JSON.stringify(a.assignedQas) : '', QaThreadTs: a.qaThreadTs || ''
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
        READY_KEYS.concat(['assignedQas', 'qaThreadTs']).forEach(function (k) { merged[k] = before[k]; });
        merged.source = before.source; merged.createdAt = before.createdAt;
        merged.slackTs = before.slackTs || inc.slackTs || '';
        merged.postedAt = before.postedAt || inc.postedAt || '';
        if (JSON.stringify(axoToRow_(merged)) === JSON.stringify(axoToRow_(before))) return;
        merged.updatedAt = now;
        sh.getRange(existingRow._row, 1, 1, AXO_HEADERS.length)
          .setNumberFormat('@')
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

var READY_KEYS = ['readiness', 'readySystem', 'readyAt', 'readyTs', 'readySource', 'readyBy', 'readyNote', 'threadReplyTs'];

/* Fetch posts since `oldestTs`, parse them, pull assignee replies, upsert.
   Thread replies are fetched only when a thread has a reply newer than the
   one last read (ThreadReplyTs), so a wide window stays cheap. Ready-for-QA
   replies found there are applied after the upsert (applyReadiness_). */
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

  var known = {};
  readRows_(AXO_SHEET, AXO_HEADERS).forEach(function (r) { if (r.SlackTs) known[r.SlackTs] = r; });
  var parsed = [], signals = [], threadSeen = [], qaReplies = [], maxTs = Number(prop_('SLACK_LAST_TS') || 0);
  // Slack allows ~50 conversations.replies calls a minute; the rest wait for the next run
  // (history comes newest first, so the newest threads are read first).
  var fetchBudget = Number(prop_('REPLY_FETCH_MAX') || 25);
  messages.forEach(function (msg) {
    if (msg.subtype === 'channel_join' || msg.subtype === 'channel_leave') return;
    if (Number(msg.ts) > maxTs) maxTs = Number(msg.ts);
    var text = messageText_(msg);
    var ids = mentionIds_(text);
    var replies = [];
    var row = known[msg.ts];
    var seenTs = row ? String(row.ThreadReplyTs || '') : '';
    var fresh = !msg.latest_reply || !seenTs || Number(msg.latest_reply) > Number(seenTs);
    var closed = row && (row.State || 'Active') === 'Closed';
    if (msg.reply_count && !opts.noReplies && fresh && !closed && fetchBudget-- > 0) {
      try {
        replies = (slackApi_('conversations.replies', { channel: channel, ts: msg.ts, limit: 200 }).messages || [])
          .filter(function (r) { return r.ts !== msg.ts; })
          .map(function (r) { return { ts: r.ts, user: r.user || '', text: r.text || (r.blocks ? blocksToText(r.blocks) : '') }; });
      } catch (e) { console.warn('replies failed for ' + msg.ts + ': ' + e.message); replies = null; }
      (replies || []).forEach(function (r) { ids = ids.concat(mentionIds_(r.text)); if (r.user) ids.push(r.user); });
    }
    var names = ids.length ? userNames_(ids) : {};
    rememberSlackUsers_(names);
    var axo = parseAxoPost(text, names);
    if (!axo) return;
    (replies || []).forEach(function (r) {
      parseAssignments(r.text, names).forEach(function (a) {
        if (a.axoNumber === axo.axoNumber && axo.devAssignees.indexOf(a.assignee) < 0) axo.devAssignees.push(a.assignee);
      });
    });
    if (replies && replies.length) {
      var hold = false;
      replies.forEach(function (r) {
        // QA status replies ("Initial testing passed <file>") become tracker updates;
        // ids are the reply ts, so re-reading a thread never duplicates them.
        if (isQaName_(names[r.user])) qaReplies.push({ axoNumber: axo.axoNumber, ts: r.ts, who: names[r.user], text: r.text, link: slackPermalink_(channel, r.ts, msg.ts) });
        if (seenTs && Number(r.ts) <= Number(seenTs)) return;
        // QAs talk in the same thread ("testing in 1006 now"); only dev/BA/workflow replies count.
        if (isQaName_(names[r.user])) return;
        var sig = parseReadySignal(r.text, names);
        var ping = !sig && isAssignTesterPing(r.text);
        if (!sig && !ping) return;
        // A bare workflow ping has no system; wait a few minutes for the dev's reply that names it.
        if (ping && Date.now() / 1000 - Number(r.ts) < READY_PING_WAIT_MIN * 60) { hold = true; return; }
        signals.push({
          axoNumber: axo.axoNumber, stage: sig ? sig.stage : '', system: sig ? sig.system : '', ts: r.ts,
          by: ping ? 'NPD Axo Assignment workflow' : (names[r.user] || r.user || ''),
          note: cleanSlackText(r.text, names).replace(/\s+/g, ' ').trim().slice(0, 140),
          link: slackPermalink_(channel, r.ts, msg.ts)
        });
      });
      if (!hold) threadSeen.push({ axoNumber: axo.axoNumber, ts: replies[replies.length - 1].ts });
    }
    axo.slackTs = msg.ts;
    axo.postedAt = tsToIso_(msg.ts);
    parsed.push(axo);
  });

  // Oldest first so the earliest post for an AXO number is the one recorded.
  parsed.sort(function (a, b) { return Number(a.slackTs) - Number(b.slackTs); });
  var result = upsertAxos_(parsed, 'slack');
  if (!opts.noReplies) result.ready = applyReadiness_(signals, threadSeen, opts);
  if (!opts.noReplies && String(prop_('SLACK_QA_UPDATES')).toLowerCase() !== 'off') result.qaUpdates = applySlackQaUpdates_(qaReplies);
  if (maxTs) setProp_('SLACK_LAST_TS', maxTs);
  setProp_('SLACK_LAST_SYNC', JSON.stringify({
    at: nowIso_(), scanned: messages.length, parsed: parsed.length,
    added: result.added.length, updated: result.updated.length
  }));
  return result;
}

/* ============================================================
   READY FOR QA
   Detects when an AXO is ready for QA testing and posts it to the QA
   channel. Signals (parsed in Parser.gs):
     • #axo-assignments thread replies: "ready for testing in 1006" → Initial;
       "Ok to move to Develop" / "8080" → Develop. The workflow's "Please assign
       a tester" reply counts too, taking the system from the dev's reply.
     • #npd-cloud-testing (optional, CLOUD_TESTING_CHANNEL_ID): a deploy
       request naming "AXO 15764" and a system, once a reply confirms it
       ("this is deployed", "done", "fyi @QA"). Needs channels:history.
   Each AXO keeps its latest signal (Readiness, ReadySystem, ReadySource …).
   A post goes out when the stage or system changes, or when the dev says
   it's ready again after a Failed update. The first run after install,
   and backfills, only record; they never post.
   Script Properties:
     • CLOUD_TESTING_CHANNEL_ID   ID of #npd-cloud-testing (C…); blank = off
     • PHP_DEPLOY_CHANNEL_ID      ID of #php-client-deployment-updates (G…/C…);
                                  develop merge requests whose thread says
                                  "Deployed to server" / "for testing"; blank = off
     • TEST_DEPLOY_CHANNEL_ID     optional test channel read the same way (e.g.
                                  #fake_deployment_requests); blank = off
     • READY_WINDOW_DAYS          days of #axo-assignments threads to watch (14)
     • READY_NOTIFY_MAX_HOURS     don't post signals older than this (24)
   ============================================================ */
var READY_PING_WAIT_MIN = 10;

function slackPermalink_(channel, ts, threadTs) {
  var team = slackTeamUrl_();
  if (!team || !channel || !/^\d+\.\d+$/.test(String(ts))) return '';
  var url = team.replace(/\/?$/, '/') + 'archives/' + channel + '/p' + String(ts).replace('.', '');
  if (threadTs && threadTs !== ts) url += '?thread_ts=' + threadTs + '&cid=' + channel;
  return url;
}

/* Apply ready signals to the AXOs tab and post the ones that are news.
   `threadSeen` advances each thread's ThreadReplyTs so replies aren't re-read.
   Returns the AXO numbers whose readiness changed. */
// A second ready signal this long after the last one counts as a redeploy even on the same system.
var REDEPLOY_GAP_MIN = 30;
function applyReadiness_(signals, threadSeen, opts) {
  opts = opts || {};
  var changed = [], posts = [];
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sh = sheet_(AXO_SHEET, AXO_HEADERS);
    var rows = {};
    readRows_(AXO_SHEET, AXO_HEADERS).forEach(function (r) { rows[r.AxoNumber] = r; });
    var ups = {};
    readRows_(UPDATE_SHEET, UPDATE_HEADERS).forEach(function (u) { (ups[u.AxoNumber] = ups[u.AxoNumber] || []).push(u); });
    var dirty = {};
    (threadSeen || []).forEach(function (t) {
      var r = rows[t.axoNumber];
      if (r && Number(t.ts) > Number(r.ThreadReplyTs || 0)) { r.ThreadReplyTs = t.ts; dirty[t.axoNumber] = true; }
    });

    var lastAssign = {};
    readRows_(ASSIGN_SHEET, ASSIGN_HEADERS).forEach(function (x) {
      if (String(x.CreatedAt) > String(lastAssign[x.AxoNumber] || '')) lastAssign[x.AxoNumber] = String(x.CreatedAt);
    });
    var cleared = [];
    var init = !!prop_('READY_INIT');
    var maxAge = Number(prop_('READY_NOTIFY_MAX_HOURS') || 24) * 3600;
    var byAxo = {};
    (signals || []).forEach(function (s) { (byAxo[s.axoNumber] = byAxo[s.axoNumber] || []).push(s); });
    Object.keys(byAxo).forEach(function (num) {
      var r = rows[num];
      if (!r || (r.State || 'Active') === 'Closed') return;
      var list = byAxo[num].filter(function (s) { return Number(s.ts) > Number(r.ReadyTs || 0); })
        .sort(function (a, b) { return Number(a.ts) - Number(b.ts); });
      if (!list.length) return;
      var mine = ups[num] || [];
      var passedInitial = mine.some(function (u) { return u.Status === 'Passed - Initial'; }) || /\[\s*back[\s-]?end\s*\]/i.test(r.Title);
      // A stage-less signal is the workflow's "Please assign a tester" ping. It is not a
      // deploy: after Initial passed, Develop waits for an actual 8080 deploy (Tessa, 2026-12-15).
      if (passedInitial) list = list.filter(function (s) { return !!s.stage; });
      if (!list.length) return;
      list.forEach(function (s) { if (!s.stage) s.stage = 'initial'; });
      var sig = list[list.length - 1];
      var system = sig.system;
      if (!system) {
        var prior = list.filter(function (s) { return s.system && s.stage === sig.stage; }).pop();
        system = prior ? prior.system : (r.Readiness === sig.stage ? r.ReadySystem : '');
        if (!system && sig.stage === 'develop') system = '8080';
      }
      var news = sig.stage !== r.Readiness || system !== r.ReadySystem ||
        mine.some(function (u) { return /^Failed/.test(u.Status) && String(u.CreatedAt) > String(r.ReadyAt || ''); });
      // A redeploy (another ready signal after an earlier one, initial or develop) sends the AXO
      // back to Ready to test: the QAs it was assigned to before are cleared (Tessa, 2026-12-10).
      var hadSignal = !!r.Readiness && !!r.ReadyTs;
      var redeploy = hadSignal && (news || Number(sig.ts) - Number(r.ReadyTs) > REDEPLOY_GAP_MIN * 60);
      var sigIso = tsToIso_(sig.ts);
      var fresh = init && !opts.silent && Date.now() / 1000 - Number(sig.ts) <= maxAge;
      if (redeploy && fresh && jsonList_(r.AssignedQAs).length && String(lastAssign[num] || '') < sigIso) {
        cleared.push({ axoNumber: num, was: jsonList_(r.AssignedQAs), stage: sig.stage, system: system });
        r._cleared = jsonList_(r.AssignedQAs);
        r.AssignedQAs = '';
      }
      if (redeploy) news = true;
      r.Readiness = sig.stage; r.ReadySystem = system; r.ReadyTs = sig.ts; r.ReadyAt = tsToIso_(sig.ts);
      r.ReadySource = sig.link || ''; r.ReadyBy = sig.by || ''; r.ReadyNote = sig.note || '';
      dirty[num] = true;
      if (!news) return;
      changed.push(num);
      if (init && !opts.silent && Date.now() / 1000 - Number(sig.ts) <= maxAge) {
        var qas = {}; mine.forEach(function (u) { if (u.QA) qas[u.QA] = 1; });
        posts.push({ row: r, qas: Object.keys(qas) });
      }
    });

    Object.keys(dirty).forEach(function (num) {
      var r = rows[num];
      sh.getRange(r._row, 1, 1, AXO_HEADERS.length).setNumberFormat('@').setValues([rowValues_(r, AXO_HEADERS)]);
    });
    if (cleared.length) {
      var ash = sheet_(ASSIGN_SHEET, ASSIGN_HEADERS), now = nowIso_();
      ash.getRange(ash.getLastRow() + 1, 1, cleared.length, ASSIGN_HEADERS.length).setNumberFormat('@').setValues(cleared.map(function (c) {
        return rowValues_({ Id: Utilities.getUuid(), AxoNumber: c.axoNumber, By: 'Tracker', AssignedTo: '[]',
          Note: 'Redeployed for ' + (c.stage === 'develop' ? 'Develop' : 'Initial') + ' testing' + (c.system ? ' in ' + c.system : '') +
            '; cleared ' + c.was.join(', ') + ' so it is back in Ready to test.', CreatedAt: now }, ASSIGN_HEADERS);
      }));
    }
    if (!init && !opts.silent) setProp_('READY_INIT', nowIso_());
  } finally {
    lock.releaseLock();
  }
  if (cleared.length) console.log('Redeployed, QA cleared: ' + cleared.map(function (c) { return c.axoNumber + ' (was ' + c.was.join(', ') + ')'; }).join('; '));

  if (posts.length) {
    var trackerUrl = '';
    try { trackerUrl = ScriptApp.getService().getUrl() || ''; } catch (e) {}
    posts.slice(0, NOTIFY_MAX).forEach(function (p) {
      try { postAboutAxo_(p.row, readyMessage_(p.row, trackerUrl, p.qas)); }
      catch (e) {
        setProp_('SLACK_NOTIFY_ERROR', JSON.stringify({ at: nowIso_(), error: e.message }));
        console.warn('ready notify failed: ' + e.message);
      }
    });
  }
  return changed;
}

/* ---------- on-shift QA mentions ----------
   Ready posts @mention the QAs whose usual shift (QAs tab, Shift) is the
   current Manila shift. Shift hours (Tessa, 2026-12-09): Day 5 AM-2 PM,
   Mid 1 PM-10 PM, Night 10 PM-7 AM. Where shifts overlap (5-7 AM, 1-2 PM)
   everyone on either shift is tagged. Slack IDs come from the QAs tab SlackId column; a
   blank one is filled from Slack users the sync has seen whose name starts
   with the QA's name ("Glenn - QA" for Glenn). READY_MENTION=off turns it off. */
var SHIFT_HOURS = { Day: [5, 14], Mid: [13, 22], Night: [22, 7] }; // [start, end) Manila hour

/* Shifts on duty at this moment (one, or two during an overlap). */
function shiftsOnNow_(date) {
  var d = date || new Date();
  var h = (d.getUTCHours() + 8) % 24 + d.getUTCMinutes() / 60; // Manila is UTC+8 all year
  return SHIFTS.filter(function (name) {
    var r = SHIFT_HOURS[name];
    return r[0] < r[1] ? h >= r[0] && h < r[1] : h >= r[0] || h < r[1];
  });
}

/* Keep an id -> Slack name directory of users seen by the sync (mentions in
   the AXO posts tag every QA), so QA names can be matched to Slack IDs. */
function rememberSlackUsers_(names) {
  var add = Object.keys(names || {}).filter(function (id) { return /^[UW][A-Z0-9]+$/.test(id) && names[id] && names[id] !== id; });
  if (!add.length) return;
  var dir = {};
  try { dir = JSON.parse(prop_('SLACK_USER_DIR') || '{}'); } catch (e) {}
  var changed = false;
  add.forEach(function (id) { if (dir[id] !== names[id]) { dir[id] = names[id]; changed = true; } });
  if (changed) setProp_('SLACK_USER_DIR', JSON.stringify(dir));
}

function slackIdForQa_(name, dir) {
  var n = String(name || '').trim().toLowerCase();
  if (!n) return '';
  var hits = Object.keys(dir).filter(function (id) {
    var d = String(dir[id]).trim().toLowerCase();
    return d === n || d.indexOf(n + ' ') === 0 || d.indexOf(n + '-') === 0;
  });
  // Prefer a "- QA" account when a name is shared (e.g. a dev with the same first name).
  var qa = hits.filter(function (id) { return /(^|[\s-])qa$/i.test(String(dir[id]).trim()); });
  if (qa.length === 1) return qa[0];
  return hits.length === 1 ? hits[0] : '';
}

/* QAs on the current shift as [{ name, id }], filling blank SlackIds in the QAs tab. */
function onShiftQas_() {
  var on = shiftsOnNow_().map(function (x) { return x.toLowerCase(); });
  var dir = {};
  try { dir = JSON.parse(prop_('SLACK_USER_DIR') || '{}'); } catch (e) {}
  return activeQas_().filter(function (r) {
    return on.indexOf(String(r.Shift || '').trim().toLowerCase()) >= 0;
  }).map(function (r) { return { name: r.Name, id: qaSlackId_(r, dir) }; });
}

/* A QAs-tab row's Slack ID: the SlackId column, else looked up from Slack
   names the sync has seen (and saved back to the column). */
function qaSlackId_(r, dir) {
  var id = String(r.SlackId || '').trim().replace(/^<@|>$/g, '');
  if (id) return id;
  if (!dir) { dir = {}; try { dir = JSON.parse(prop_('SLACK_USER_DIR') || '{}'); } catch (e) {} }
  id = slackIdForQa_(r.Name, dir);
  if (id) sheet_(QA_SHEET, QA_HEADERS).getRange(r._row, QA_HEADERS.indexOf('SlackId') + 1).setValue(id);
  return id;
}

/* "<@U123>" when the QA's Slack ID is known, else their name. */
function qaMention_(name) {
  var r = activeQas_().filter(function (q) { return q.Name === name; })[0];
  var id = r ? qaSlackId_(r) : '';
  return /^[UW][A-Z0-9]+$/.test(id) ? '<@' + id + '>' : slackEsc_(name);
}

function onShiftLine_() {
  if (String(prop_('READY_MENTION')).toLowerCase() === 'off') return '';
  var qas = onShiftQas_();
  if (!qas.length) return '';
  return shiftsOnNow_().join(' + ') + ' shift: ' + qas.map(function (q) {
    return /^[UW][A-Z0-9]+$/.test(q.id) ? '<@' + q.id + '>' : slackEsc_(q.name);
  }).join(' ');
}

/* Short priority for Slack: "BUG - CRITICAL" and "CRITICAL" -> CRITICAL, "HIGH (showstopper…)" -> HIGH. */
function prioWord_(p) {
  var s = String(p || '').trim();
  if (/^(bug\b.*\b)?critical\b/i.test(s)) return 'CRITICAL';
  return s.split(/[\s(]/)[0].toUpperCase();
}

function readyMessage_(r, trackerUrl, qas) {
  var dev = r.Readiness === 'develop';
  var head = (dev ? ':rocket: *AXO ' : ':large_green_circle: *AXO ') + slackEsc_(r.AxoNumber) + ' is ready for ' +
    (dev ? 'Develop' : 'Initial') + ' testing' + (r.ReadySystem ? ' in ' + slackEsc_(r.ReadySystem) : '') + '*' +
    (r.Priority ? ' · ' + slackEsc_(prioWord_(r.Priority)) : '');
  var said = r.ReadyNote ? '_' + slackEsc_(r.ReadyBy || 'Dev') + ': "' + slackEsc_(r.ReadyNote) + '"_' : '';
  var who = dev && qas && qas.length ? 'Tested earlier by ' + slackEsc_(qas.join(', ')) : '';
  if (r._cleared && r._cleared.length) who = (who ? who + ' · ' : '') + 'Redeployed: ' + slackEsc_(r._cleared.join(', ')) + ' unassigned, back in Ready to test';
  var links = [];
  if (/^https?:\/\//.test(String(r.ReadySource || ''))) links.push('<' + r.ReadySource + '|See the message>');
  if (trackerUrl) links.push('<' + trackerUrl + '|Open the tracker>');
  if (/^https?:\/\//.test(String(r.Link || ''))) links.push('<' + r.Link + '|Axosoft>');
  var tag = '';
  try { tag = onShiftLine_(); } catch (e) { console.warn('on-shift mentions: ' + e.message); }
  return [head, slackEsc_(r.Title || ''), said, who, links.join(' · '), tag].filter(Boolean).join('\n');
}

/* #npd-cloud-testing: deploy requests that name an AXO and a system count
   once a reply confirms the deploy. Errors are recorded, never thrown, so
   the main sync keeps working without this channel. */
/* Channels read as deploy-request channels: #npd-cloud-testing, plus an
   optional test channel (TEST_DEPLOY_CHANNEL_ID, e.g. #fake_deployment_requests
   for the team to try the tracker; Tessa, 2026-12-10). Clear that property to
   stop reading it. */
function deployChannels_() {
  var out = [];
  var main = prop_('CLOUD_TESTING_CHANNEL_ID'), test = prop_('TEST_DEPLOY_CHANNEL_ID');
  if (main) out.push({ id: main, label: '#npd-cloud-testing', seenKey: 'CLOUD_SEEN' });
  if (test && test !== main) out.push({ id: test, label: '#' + (prop_('TEST_DEPLOY_CHANNEL_NAME') || 'fake_deployment_requests'), seenKey: 'CLOUD_SEEN_TEST' });
  // #php-client-deployment-updates (Glenn, 2026-12-11): GitLab "Deployment Merge Request"
  // posts for develop; a "Deployed to server" / "for testing" reply = ready in 8080.
  var php = prop_('PHP_DEPLOY_CHANNEL_ID');
  if (php && php !== main && php !== test) out.push({ id: php, label: '#php-client-deployment-updates', seenKey: 'PHP_DEPLOY_SEEN', merge: true });
  return out;
}

function syncCloudTesting_() {
  var out = [];
  deployChannels_().forEach(function (c) { out = out.concat(syncDeployChannel_(c)); });
  return out;
}

function syncDeployChannel_(c) {
  var channel = c.id;
  try {
    var days = Number(prop_('CLOUD_WINDOW_DAYS') || 3);
    var oldest = Date.now() / 1000 - days * 86400;
    var messages = [], cursor = '';
    do {
      var page = slackApi_('conversations.history', { channel: channel, oldest: String(oldest), limit: 200, cursor: cursor });
      messages = messages.concat(page.messages || []);
      cursor = (page.response_metadata && page.response_metadata.next_cursor) || '';
    } while (cursor);
    var seen = {};
    try { seen = JSON.parse(prop_(c.seenKey) || '{}'); } catch (e) {}
    var signals = [];
    messages.forEach(function (msg) {
      var text = msg.text || (msg.blocks ? blocksToText(msg.blocks) : '');
      var nums = axoNumbersIn(text), system = c.merge ? mergeRequestTarget(text) : deployTargetSystem(text);
      if (!nums.length || !system || !msg.reply_count) return;
      if (seen[msg.ts] && msg.latest_reply && Number(msg.latest_reply) <= Number(seen[msg.ts])) return;
      var replies = (slackApi_('conversations.replies', { channel: channel, ts: msg.ts, limit: 200 }).messages || [])
        .filter(function (r) { return r.ts !== msg.ts; });
      var isOk = c.merge ? isMergeDeployedReply : isDeployedReply;
      var ok = replies.filter(function (r) { return isOk(r.text || (r.blocks ? blocksToText(r.blocks) : '')); })[0];
      seen[msg.ts] = msg.latest_reply || (replies.length ? replies[replies.length - 1].ts : msg.ts);
      if (!ok) return;
      // The confirming reply's own system wins over the request's: a request for 8080
      // answered "Deployed feature/axo-15792 to 1003 as well" is Initial in 1003 (Tessa, 2026-12-11).
      var okSystem = c.merge ? '' : deployTargetSystem(ok.text || (ok.blocks ? blocksToText(ok.blocks) : ''));
      var sys = okSystem || system;
      var names = userNames_([ok.user].concat(mentionIds_(ok.text)).filter(Boolean));
      nums.forEach(function (n) {
        signals.push({
          axoNumber: n, stage: readyStageFor_(sys), system: sys, ts: ok.ts,
          by: (names[ok.user] || ok.username || (ok.bot_profile && ok.bot_profile.name) || ok.user || 'Dev') + ' in ' + c.label,
          note: cleanSlackText(ok.text || '', names).replace(/\s+/g, ' ').trim().slice(0, 140),
          link: slackPermalink_(channel, ok.ts, msg.ts)
        });
      });
    });
    Object.keys(seen).forEach(function (ts) { if (Number(ts) < oldest) delete seen[ts]; });
    setProp_(c.seenKey, JSON.stringify(seen));
    setProp_('CLOUD_LAST_ERROR', '');
    return applyReadiness_(signals, [], {});
  } catch (e) {
    var msg = /missing_scope/.test(e.message)
      ? 'The Slack token cannot read ' + c.label + '. Add channels:history under User Token Scopes in api.slack.com/apps > NPD QA Tracker, reinstall, and paste the new token into SLACK_USER_TOKEN.'
      : /not_in_channel|channel_not_found/.test(e.message) ? c.label + ': the Slack account behind SLACK_USER_TOKEN must be a member of the channel, and the ID must be the C…/G… channel ID (' + e.message + ').'
      : c.label + ': ' + e.message;
    setProp_('CLOUD_LAST_ERROR', JSON.stringify({ at: nowIso_(), error: msg }));
    console.warn('cloud-testing sync: ' + msg);
    return [];
  }
}

/* Run from the editor: logs the newest posts of #php-client-deployment-updates
   (or another deploy channel id passed in) with every text part Slack sends
   and what the tracker's rules make of them. Read-only. */
function debugDeployChannel(channelId, n) {
  var c = deployChannels_().filter(function (x) { return x.id === (channelId || prop_('PHP_DEPLOY_CHANNEL_ID')); })[0];
  if (!c) throw new Error('No deploy channel with that id; set PHP_DEPLOY_CHANNEL_ID first.');
  var hist = slackApi_('conversations.history', { channel: c.id, limit: n || 12 }).messages || [];
  var att = function (m) {
    return (m.attachments || []).map(function (a) {
      return [a.pretext, a.title, a.text, a.fallback].concat((a.fields || []).map(function (f) { return f.title + ': ' + f.value; })).filter(Boolean).join(' | ');
    }).join(' || ');
  };
  hist.forEach(function (m) {
    var t = deployMsgText_(m);
    console.log('--- ' + m.ts + ' sub=' + (m.subtype || '') + ' bot=' + (m.bot_id || '') + ' user=' + (m.user || '') + ' replies=' + (m.reply_count || 0) +
      '\nTEXT: ' + (m.text || '') + '\nBLOCKS: ' + (m.blocks ? blocksToText(m.blocks) : '') + '\nATTACH: ' + att(m) +
      '\n=> axos=' + axoNumbersIn(t).join(',') + ' target=' + (c.merge ? mergeRequestTarget(t) : deployTargetSystem(t)));
    if (!m.reply_count) return;
    (slackApi_('conversations.replies', { channel: c.id, ts: m.ts, limit: 50 }).messages || []).slice(1).forEach(function (r) {
      var rt = deployMsgText_(r);
      console.log('    reply ' + r.ts + ' bot=' + (r.bot_id || '') + ' user=' + (r.user || '') + ' ok=' + (c.merge ? isMergeDeployedReply(rt) : isDeployedReply(rt)) + ' :: ' + rt.replace(/\s+/g, ' ').slice(0, 300));
    });
  });
}

/* Every text part of a deploy-channel message: text, blocks and legacy
   attachments (GitLab and workflow bots often put the content there). */
function deployMsgText_(m) {
  var parts = [m.text || '', m.blocks ? blocksToText(m.blocks) : ''];
  (m.attachments || []).forEach(function (a) {
    parts.push(a.pretext, a.title, a.text, a.fallback);
    (a.fields || []).forEach(function (f) { parts.push(f.title, f.value); });
    if (a.blocks) parts.push(blocksToText(a.blocks));
  });
  var seen = {};
  return parts.filter(function (x) { x = String(x || '').trim(); if (!x || seen[x]) return false; seen[x] = 1; return true; }).join('\n');
}

/* Run from the editor to check #npd-cloud-testing access and what would match. */
function testCloudTestingConnection() {
  var chans = deployChannels_();
  if (!chans.length) throw new Error('Set CLOUD_TESTING_CHANNEL_ID (and optionally TEST_DEPLOY_CHANNEL_ID) in Script Properties first.');
  chans.forEach(function (c) {
    var hist;
    try { hist = slackApi_('conversations.history', { channel: c.id, limit: 50 }); }
    catch (e) {
      if (/missing_scope/.test(e.message)) throw new Error('Token lacks channels:history (public) or groups:history (private). Add it under User Token Scopes, reinstall the app, and update SLACK_USER_TOKEN.');
      if (/not_in_channel|channel_not_found/.test(e.message)) throw new Error(c.label + ': join the channel with the Slack account behind SLACK_USER_TOKEN and check the ID (' + e.message + ').');
      throw e;
    }
    var txt = function (m) { return m.text || (m.blocks ? blocksToText(m.blocks) : ''); };
    var target = function (m) { return c.merge ? mergeRequestTarget(txt(m)) : deployTargetSystem(txt(m)); };
    var hits = (hist.messages || []).filter(function (m) { return axoNumbersIn(txt(m)).length && target(m); });
    console.log(c.label + ': read ' + (hist.messages || []).length + ' messages; ' + hits.length + ' deploy requests name an AXO and a system.');
    hits.forEach(function (m) { console.log('  ' + axoNumbersIn(txt(m)).join(',') + ' → ' + target(m) + ' · ' + (m.reply_count || 0) + ' replies'); });
  });
}

/* Run from the editor to post one sample ready message for the newest ready AXO. */
function testReadyNotification() {
  var rows = readRows_(AXO_SHEET, AXO_HEADERS).filter(function (r) { return r.Readiness; });
  if (!rows.length) throw new Error('No AXO has a ready signal yet.');
  rows.sort(function (a, b) { return String(b.ReadyAt).localeCompare(String(a.ReadyAt)); });
  var trackerUrl = ''; try { trackerUrl = ScriptApp.getService().getUrl() || ''; } catch (e) {}
  postToQaChannel_('(test) ' + readyMessage_(rows[0], trackerUrl, []));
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
  var head = ':new: *New AXO ' + slackEsc_(a.AxoNumber) + '*' + (a.Priority ? ' · ' + slackEsc_(prioWord_(a.Priority)) : '');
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

function newAxoText_(r, trackerUrl) {
  var team = slackTeamUrl_(), src = prop_('SLACK_CHANNEL_ID');
  var thread = team && src && /^\d+\.\d+$/.test(String(r.SlackTs)) ? team.replace(/\/?$/, '/') + 'archives/' + src + '/p' + String(r.SlackTs).replace('.', '') : '';
  return newAxoMessage_(r, trackerUrl, thread);
}

function notifyNewAxos_(numbers) {
  if (!numbers || !numbers.length || !notifyConfigured_()) return 0;
  var want = {}; numbers.forEach(function (n) { want[n] = true; });
  var dayAgo = new Date(Date.now() - 864e5).toISOString();
  var rows = readRows_(AXO_SHEET, AXO_HEADERS).filter(function (r) {
    // A ready alert in the same sync may already have posted this AXO's parent.
    if (threadsOn_() && r.QaThreadTs) return false;
    return want[r.AxoNumber] && String(r.PostedAt || r.CreatedAt) >= dayAgo;
  });
  if (!rows.length) return 0;
  var trackerUrl = '';
  try { trackerUrl = ScriptApp.getService().getUrl() || ''; } catch (e) {}
  var texts = rows.slice(0, NOTIFY_MAX).map(function (r) { return newAxoText_(r, trackerUrl); });
  if (rows.length > NOTIFY_MAX) texts.push('…and ' + (rows.length - NOTIFY_MAX) + ' more new AXOs.' + (trackerUrl ? ' <' + trackerUrl + '|Open the tracker>' : ''));
  var sent = 0;
  texts.forEach(function (text, i) {
    try {
      var r = i < NOTIFY_MAX ? rows[i] : null;
      if (r && threadsOn_()) {
        // Becomes the AXO's thread parent: later tracker posts reply under it.
        var ts = slackPost_(text, '');
        if (ts) saveQaThreadTs_(r.AxoNumber, ts);
      } else postToQaChannel_(text);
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
  'Needs Monitoring', 'In Progress'];
var HANDOVER_ORDER = ['Urgent/High Prio', 'Blocked', 'Failed - Develop/Deployment', 'Failed - Initial', '',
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

/* ---------- posting to #endorsement-npd-qa ----------
   Two ways to post:
     • SLACK_BOT_TOKEN (xoxb-…, bot scope chat:write) + SLACK_NOTIFY_CHANNEL:
       posts as the NPD QA Tracker app and keeps one thread per AXO. The first
       post about an AXO (the :new: post) is the parent; ready-to-test alerts,
       assign/hand-over notices and QA updates reply under it. The parent's ts
       is kept in the AXOs tab, QaThreadTs.
     • SLACK_NOTIFY_WEBHOOK only (the old setup): every post is top-level,
       because incoming webhooks can't reply in threads.
   THREAD_QA_UPDATES=off stops QA updates from being posted. */
function threadsOn_() { return !!(prop_('SLACK_BOT_TOKEN') && prop_('SLACK_NOTIFY_CHANNEL')); }
function notifyConfigured_() { return threadsOn_() || !!prop_('SLACK_NOTIFY_WEBHOOK') || !!prop_('SLACK_NOTIFY_CHANNEL'); }

/* chat.postMessage with the bot token. Returns the new message's ts. */
function slackPost_(text, threadTs) {
  var payload = { channel: prop_('SLACK_NOTIFY_CHANNEL'), text: text, unfurl_links: false, unfurl_media: false };
  if (threadTs) payload.thread_ts = threadTs;
  var r = JSON.parse(UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
    method: 'post', contentType: 'application/json; charset=utf-8', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + prop_('SLACK_BOT_TOKEN') }, payload: JSON.stringify(payload)
  }).getContentText() || '{}');
  if (r.ok) return r.ts || (r.message && r.message.ts) || '';
  if (r.error === 'missing_scope') throw new Error('The Slack bot token cannot post. In api.slack.com/apps > NPD QA Tracker > OAuth & Permissions, add chat:write under Bot Token Scopes, reinstall the app, and paste the Bot User OAuth Token into SLACK_BOT_TOKEN.');
  if (r.error === 'not_in_channel' || r.error === 'channel_not_found') throw new Error('The NPD QA Tracker app is not in the channel in SLACK_NOTIFY_CHANNEL. In #endorsement-npd-qa type /invite @NPD QA Tracker, and check the channel ID.');
  if (r.error === 'invalid_auth' || r.error === 'token_revoked' || r.error === 'not_authed') throw new Error('SLACK_BOT_TOKEN is not valid any more. Copy the Bot User OAuth Token again from api.slack.com/apps > NPD QA Tracker > OAuth & Permissions.');
  throw new Error('Slack error: ' + r.error);
}

function postToQaChannel_(text) {
  if (threadsOn_()) { slackPost_(text, ''); return; }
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
  if (!channel) throw new Error('Posting to Slack is not set up. Add SLACK_BOT_TOKEN and SLACK_NOTIFY_CHANNEL (or SLACK_NOTIFY_WEBHOOK) in Script Properties.');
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

function saveQaThreadTs_(axoNumber, ts) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var row = readRows_(AXO_SHEET, AXO_HEADERS).filter(function (r) { return r.AxoNumber === String(axoNumber); })[0];
    // Text format first: as a number, Sheets keeps only 15 digits and the ts
    // (e.g. 1796933148.961359) loses its last digit, so replies miss the thread.
    if (row) sheet_(AXO_SHEET, AXO_HEADERS).getRange(row._row, AXO_HEADERS.indexOf('QaThreadTs') + 1).setNumberFormat('@').setValue(String(ts));
  } finally { lock.releaseLock(); }
}

/* AXOs posted before threads were turned on already have a :new: post in the
   channel (from the webhook). Find it so replies go under it instead of a
   second parent. Reads the channel with the user token; cached for 30 min.
   Any failure (scope, rate limit) just means a fresh parent is posted. */
var PARENT_SCAN_DAYS = 45;
function existingParents_() {
  var cache = CacheService.getScriptCache(), hit = cache.get('qa_parents');
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  var map = {}, cursor = '', oldest = String(Math.floor(Date.now() / 1000 - PARENT_SCAN_DAYS * 86400));
  try {
    for (var page = 0; page < 10; page++) {
      var res = slackApi_('conversations.history', { channel: prop_('SLACK_NOTIFY_CHANNEL'), oldest: oldest, limit: 200, cursor: cursor });
      (res.messages || []).forEach(function (m) {
        var hit = /^:new: \*New AXO (\d{3,})\*/.exec(String(m.text || ''));
        if (hit && (m.bot_id || m.subtype === 'bot_message') && !map[hit[1]]) map[hit[1]] = m.ts; // newest wins
      });
      cursor = res.response_metadata && res.response_metadata.next_cursor;
      if (!cursor) break;
    }
  } catch (e) { console.warn('parent scan: ' + e.message); }
  cache.put('qa_parents', JSON.stringify(map), 1800);
  return map;
}

/* The ts to reply under for this AXO row, posting a parent if there is none. */
/* A real Slack ts always has 6 decimals. Ones saved as numbers (before the
   text-format fix) were cut to 15 digits; Slack then ignores thread_ts and
   posts top-level, so those are looked up again in the channel. */
function validTs_(ts) { return /^\d{9,}\.\d{6}$/.test(String(ts || '')); }

function qaThreadFor_(r) {
  if (validTs_(r.QaThreadTs)) return String(r.QaThreadTs);
  var ts = existingParents_()[r.AxoNumber];
  if (!ts) {
    var trackerUrl = ''; try { trackerUrl = ScriptApp.getService().getUrl() || ''; } catch (e) {}
    ts = slackPost_(newAxoText_(r, trackerUrl), '');
  }
  if (ts) { r.QaThreadTs = ts; saveQaThreadTs_(r.AxoNumber, ts); }
  return ts;
}

/* Post about one AXO: a reply in its thread when threads are on, else top-level. */
function postAboutAxo_(r, text) {
  if (!threadsOn_()) { postToQaChannel_(text); return; }
  slackPost_(text, qaThreadFor_(r));
}

/* Same, for calls from the web app: a Slack problem never fails the save. */
function postAboutAxoSafe_(axoNumber, text) {
  if (!notifyConfigured_()) return '';
  try {
    var r = readRows_(AXO_SHEET, AXO_HEADERS).filter(function (x) { return x.AxoNumber === String(axoNumber); })[0];
    if (r) postAboutAxo_(r, text);
    return '';
  } catch (e) {
    setProp_('SLACK_NOTIFY_ERROR', JSON.stringify({ at: nowIso_(), error: e.message }));
    console.warn('slack post failed: ' + e.message);
    return e.message;
  }
}

/* Run from the editor after setting SLACK_BOT_TOKEN: posts a test reply in
   the newest AXO's thread (finding or creating the parent). */
function testThreadedPost() {
  if (!threadsOn_()) throw new Error('Set SLACK_BOT_TOKEN and SLACK_NOTIFY_CHANNEL in Script Properties first.');
  var rows = readRows_(AXO_SHEET, AXO_HEADERS).filter(function (r) { return (r.State || 'Active') !== 'Closed'; });
  if (!rows.length) throw new Error('No active AXOs.');
  rows.sort(function (a, b) { return String(b.PostedAt || b.CreatedAt).localeCompare(String(a.PostedAt || a.CreatedAt)); });
  postAboutAxo_(rows[0], '(test) Tracker posts about AXO ' + slackEsc_(rows[0].AxoNumber) + ' will show up in this thread.');
  console.log('Posted a test reply under AXO ' + rows[0].AxoNumber + ' (thread ts ' + rows[0].QaThreadTs + ')');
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
  // A slow run (Slack rate limits) must not overlap the next minute's trigger.
  var cache = CacheService.getScriptCache();
  if (cache.get('sync_running')) return;
  cache.put('sync_running', '1', 330);
  try {
    // Wide enough to catch "ready for testing" replies days after the AXO was posted.
    var windowDays = Math.max(Number(prop_('SLACK_REPLY_WINDOW_DAYS') || 3), Number(prop_('READY_WINDOW_DAYS') || 14));
    var last = Number(prop_('SLACK_LAST_TS') || 0);
    var oldest = last ? last - windowDays * 86400 : Date.now() / 1000 - windowDays * 86400;
    var r = syncSince_(oldest);
    notifyNewAxos_(r.added);
    var cloud = syncCloudTesting_();
    console.log('syncSlack: added ' + r.added.join(',') + ' updated ' + r.updated.join(',') +
      ' ready ' + (r.ready || []).concat(cloud || []).join(',') + ' QA updates from Slack ' + (r.qaUpdates || []).length);
  } catch (e) {
    setProp_('SLACK_LAST_ERROR', JSON.stringify({ at: nowIso_(), error: e.message }));
    console.error('syncSlack: ' + e.message);
  } finally {
    cache.remove('sync_running');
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
  var r = syncSince_(Date.now() / 1000 - d * 86400, { silent: true });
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
    existing.forEach(function (r) { have[r.Id] = r; });

    var add = [], missing = {}, touched = {}, edited = 0;
    var upSh = sheet_(UPDATE_SHEET, UPDATE_HEADERS);
    legacy.forEach(function (u) {
      if (STATUSES.indexOf(u.status) < 0) u.status = 'In Progress';
      if (SHIFTS.indexOf(u.shift) < 0) u.shift = 'Day';
      var old = have[u.id];
      if (old) {
        // Edited in the old tracker since the last copy: bring the change over.
        if (old.Status === u.status && old.Notes === u.notes && old.QA === u.qa && old.ShiftDate === u.shiftDate && old.Shift === u.shift) return;
        var vals = rowValues_(updateToRow_(u.id, u, old.CreatedAt || u.createdAt || nowIso_(), u.updatedAt || nowIso_()), UPDATE_HEADERS);
        upSh.getRange(old._row, 1, 1, UPDATE_HEADERS.length).setNumberFormat('@').setValues([vals]);
        edited++;
        touched[u.axoNumber] = true;
        return;
      }
      if (!known[u.axoNumber]) { missing[u.axoNumber] = true; return; }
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
      if (!known[num]) return;
      var was = known[num].State || 'Active';
      if (was === want) return;
      setAxoState_(num, want);
      (want === 'Closed' ? closed : reopened).push(num);
    });
  } finally {
    lock.releaseLock();
  }
  var summary = {
    updatesAdded: add.length, updatesEdited: edited, axosTouched: Object.keys(touched).length,
    closed: closed.length, reopened: reopened.length, notInTracker: Object.keys(missing).sort()
  };
  console.log('Imported ' + summary.updatesAdded + ' updates (' + edited + ' edited) on ' + summary.axosTouched + ' AXOs. Closed ' + summary.closed +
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

/* ---------- keep in step with the old Endorsement Tracker ----------
   QAs still log shift endorsements in the old tracker, so its AXO lines are
   copied here every 15 minutes (read only; nothing is written back). New
   lines are added, lines edited there are updated here, and the open/closed
   rule is re-applied to the AXOs they touch. */
function syncOldTracker() {
  if (String(prop_('OLD_TRACKER_SYNC')).toLowerCase() === 'off') return null;
  var r = importEndorsementHistory();
  if (r.updatesAdded || r.updatesEdited) tidySlackQaUpdates();
  setProp_('OLD_TRACKER_LAST_SYNC', JSON.stringify({ at: nowIso_(), added: r.updatesAdded, edited: r.updatesEdited, notInTracker: r.notInTracker.length }));
  return r;
}

/* Run once from the editor: installs the 15-minute old-tracker trigger. */
function setupOldTrackerSync() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncOldTracker') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncOldTracker').timeBased().everyMinutes(15).create();
  console.log('syncOldTracker trigger installed (every 15 minutes).');
}

/* One-time cleanup (Tessa, 2026-12-10): the "Not Tested" status is gone.
   Moves every "Not Tested" update to a RemovedUpdates tab (kept, not lost)
   and deletes it from Updates. AXO open/closed states are left as they are. */
function removeNotTestedUpdates() {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var rows = readRows_(UPDATE_SHEET, UPDATE_HEADERS).filter(function (r) { return String(r.Status).trim().toLowerCase() === 'not tested'; });
    if (!rows.length) { console.log('No "Not Tested" updates left.'); return 0; }
    var bin = sheet_('RemovedUpdates', UPDATE_HEADERS);
    bin.getRange(bin.getLastRow() + 1, 1, rows.length, UPDATE_HEADERS.length).setNumberFormat('@')
      .setValues(rows.map(function (r) { return rowValues_(r, UPDATE_HEADERS); }));
    var sh = sheet_(UPDATE_SHEET, UPDATE_HEADERS);
    rows.map(function (r) { return r._row; }).sort(function (a, b) { return b - a; }).forEach(function (n) { sh.deleteRow(n); });
    console.log('Moved ' + rows.length + ' "Not Tested" updates to RemovedUpdates (AXOs: ' +
      rows.map(function (r) { return r.AxoNumber; }).filter(function (v, i, a) { return a.indexOf(v) === i; }).join(', ') + ').');
    return rows.length;
  } finally {
    lock.releaseLock();
  }
}

/* ---------- QA updates posted in Slack ----------
   QAs often report in the AXO's #axo-assignments thread ("Initial testing
   passed <test file>"). The sync reads those replies; parseQaSlackUpdate()
   (Parser.gs) keeps only clear status lines. Each becomes an update with id
   "slack-<reply ts>", the QA from their Slack name ("Norma - QA" -> Norma),
   the shift from the QAs tab, the test-file links and a link to the reply.
   Skipped when the same QA already logged that AXO for that shift date in
   the tracker or the old tracker (their own entry wins). A pass that meets closesAxo()
   closes the AXO; a Slack reply never reopens one. Turn off with
   SLACK_QA_UPDATES=off. */
function isQaName_(name) { return /(^|[\s-])QA$/i.test(String(name || '').trim()); }

function applySlackQaUpdates_(items) {
  if (!items || !items.length) return [];
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var axos = {};
    readRows_(AXO_SHEET, AXO_HEADERS).forEach(function (r) { axos[r.AxoNumber] = r; });
    var qas = readRows_(QA_SHEET, QA_HEADERS).filter(function (r) { return r.Name; });
    var all = readRows_(UPDATE_SHEET, UPDATE_HEADERS).map(updateFromRow_);
    var have = {}, same = {}, logged = {};
    all.forEach(function (u) {
      have[u.id] = true;
      same[[u.axoNumber, String(u.qa).toLowerCase(), u.status, u.shiftDate].join('|')] = true;
      if (!/^slack-/.test(u.id)) logged[[u.axoNumber, String(u.qa).toLowerCase(), u.shiftDate].join('|')] = true;
    });
    var add = [], added = [];
    items.slice().sort(function (a, b) { return Number(a.ts) - Number(b.ts); }).forEach(function (it) {
      var id = 'slack-' + it.ts;
      if (have[id] || !axos[it.axoNumber]) return;
      var p = parseQaSlackUpdate(it.text);
      if (!p) return;
      var raw = String(it.who || '').replace(/\s*-\s*QA\s*$/i, '').trim();
      var qa = qas.filter(function (q) { return String(q.Name).trim().toLowerCase() === raw.toLowerCase(); })[0] ||
        qas.filter(function (q) { return raw.toLowerCase().indexOf(String(q.Name).trim().toLowerCase() + ' ') === 0; })[0];
      var name = qa ? qa.Name : raw;
      if (!name) return;
      var at = tsToIso_(it.ts);
      var sh = qaShiftFor(at, qa ? String(qa.Shift || '').trim() : '');
      var key = [it.axoNumber, name.toLowerCase(), p.status, sh.shiftDate].join('|');
      // The QA already logged this AXO for that shift (here or in the old tracker): theirs wins.
      if (same[key] || logged[[it.axoNumber, name.toLowerCase(), sh.shiftDate].join('|')]) return;
      var u = {
        axoNumber: it.axoNumber, qa: name, shiftDate: sh.shiftDate, shift: sh.shift, status: p.status,
        notes: cleanSlackText(String(it.text || '').replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2')).replace(/\s+/g, ' ').trim().slice(0, 2000) + ' (from Slack)',
        files: slackLinks(it.text).concat(it.link ? [{ name: 'Slack reply', url: it.link }] : []).slice(0, 20)
      };
      add.push(rowValues_(updateToRow_(id, u, at, at), UPDATE_HEADERS));
      all.push({ id: id, axoNumber: u.axoNumber, qa: u.qa, shiftDate: u.shiftDate, shift: u.shift, status: u.status, createdAt: at });
      have[id] = true; same[key] = true;
      added.push(u.axoNumber + ' ' + u.status + ' (' + name + ')');
    });
    if (!add.length) return [];
    var up = sheet_(UPDATE_SHEET, UPDATE_HEADERS);
    up.getRange(up.getLastRow() + 1, 1, add.length, UPDATE_HEADERS.length).setNumberFormat('@').setValues(add);
    var byAxo = {};
    all.forEach(function (u) { (byAxo[u.axoNumber] = byAxo[u.axoNumber] || []).push(u); });
    added.map(function (x) { return x.split(' ')[0]; }).filter(function (v, i, a) { return a.indexOf(v) === i; }).forEach(function (num) {
      var latest = latestUpdate(byAxo[num]);
      if ((axos[num].State || 'Active') === 'Active' && latest && /^slack-/.test(latest.id) && closesAxo(axos[num].Title, latest.status)) setAxoState_(num, 'Closed');
    });
    return added;
  } finally {
    lock.releaseLock();
  }
}

/* Re-check the updates that came from Slack: re-read their status with the
   current rules, and move to RemovedUpdates the ones the QA also logged for
   that AXO and shift date in the tracker or the old tracker (e.g. the old
   tracker's copy arrived after the Slack one). Then closes AXOs whose latest
   update now closes them. Safe to re-run; syncOldTracker calls it. */
function tidySlackQaUpdates() {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var fixed = 0, removed = [], closed = [];
  try {
    var rows = readRows_(UPDATE_SHEET, UPDATE_HEADERS);
    var logged = {};
    rows.forEach(function (r) { if (!/^slack-/.test(r.Id)) logged[[r.AxoNumber, String(r.QA).toLowerCase(), r.ShiftDate].join('|')] = true; });
    var sh = sheet_(UPDATE_SHEET, UPDATE_HEADERS), col = UPDATE_HEADERS.indexOf('Status') + 1, touched = {};
    rows.forEach(function (r) {
      if (!/^slack-/.test(r.Id)) return;
      if (logged[[r.AxoNumber, String(r.QA).toLowerCase(), r.ShiftDate].join('|')]) { removed.push(r); touched[r.AxoNumber] = true; return; }
      var p = parseQaSlackUpdate(String(r.Notes || '').replace(/\s*\(from Slack\)\s*$/, ''));
      if (p && p.status !== r.Status) { sh.getRange(r._row, col).setValue(p.status); fixed++; touched[r.AxoNumber] = true; }
    });
    if (removed.length) {
      var bin = sheet_('RemovedUpdates', UPDATE_HEADERS);
      bin.getRange(bin.getLastRow() + 1, 1, removed.length, UPDATE_HEADERS.length).setNumberFormat('@')
        .setValues(removed.map(function (r) { return rowValues_(r, UPDATE_HEADERS); }));
      removed.map(function (r) { return r._row; }).sort(function (a, b) { return b - a; }).forEach(function (n) { sh.deleteRow(n); });
    }
    if (Object.keys(touched).length) {
      var byAxo = {};
      readRows_(UPDATE_SHEET, UPDATE_HEADERS).map(updateFromRow_).forEach(function (u) { (byAxo[u.axoNumber] = byAxo[u.axoNumber] || []).push(u); });
      readRows_(AXO_SHEET, AXO_HEADERS).forEach(function (a) {
        if (!touched[a.AxoNumber] || (a.State || 'Active') !== 'Active') return;
        var latest = latestUpdate(byAxo[a.AxoNumber]);
        if (latest && closesAxo(a.Title, latest.status)) { setAxoState_(a.AxoNumber, 'Closed'); closed.push(a.AxoNumber); }
      });
    }
  } finally {
    lock.releaseLock();
  }
  console.log('Slack updates: ' + fixed + ' re-read, ' + removed.length + ' moved to RemovedUpdates (also logged by the QA), ' +
    closed.length + ' AXOs closed' + (closed.length ? ': ' + closed.join(', ') : '') + '.');
  return { fixed: fixed, removed: removed.length, closed: closed };
}

/* Run from the editor (or the Sheet menu): reads every #axo-assignments
   thread from the last `days` (default 30), closed AXOs included, and adds
   the QA status replies the regular sync hasn't seen. Safe to re-run. Stops
   before Apps Script's 6-minute limit; run again to finish. */
function catchUpSlackQaUpdates(days) {
  var d = Number(days) || Number(prop_('SLACK_QA_CATCHUP_DAYS') || 30);
  var channel = prop_('SLACK_CHANNEL_ID');
  var started = Date.now();
  var messages = [], cursor = '';
  do {
    var page = slackApi_('conversations.history', { channel: channel, oldest: String(Date.now() / 1000 - d * 86400), limit: 200, cursor: cursor });
    messages = messages.concat(page.messages || []);
    cursor = (page.response_metadata && page.response_metadata.next_cursor) || '';
  } while (cursor);
  var items = [], read = 0, left = 0;
  messages.forEach(function (msg) {
    if (!msg.reply_count) return;
    if (Date.now() - started > 4.5 * 60000) { left++; return; }
    var axo = parseAxoPost(messageText_(msg));
    if (!axo) return;
    var reps = (slackApi_('conversations.replies', { channel: channel, ts: msg.ts, limit: 200 }).messages || []).filter(function (r) { return r.ts !== msg.ts; });
    read++;
    var names = userNames_(reps.map(function (r) { return r.user; }).filter(Boolean));
    reps.forEach(function (r) {
      if (isQaName_(names[r.user])) items.push({ axoNumber: axo.axoNumber, ts: r.ts, who: names[r.user], text: r.text || '', link: slackPermalink_(channel, r.ts, msg.ts) });
    });
  });
  var added = applySlackQaUpdates_(items);
  console.log('Read ' + read + ' threads (' + items.length + ' QA replies). Added ' + added.length + ' updates' +
    (left ? '; ' + left + ' threads left, run again' : '') + ':\n' + added.join('\n'));
  return { threads: read, qaReplies: items.length, added: added, left: left };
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
    assignments: readRows_(ASSIGN_SHEET, ASSIGN_HEADERS).map(assignmentFromRow_),
    slackThreads: threadsOn_(),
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
    var closes = false;
    var sh = sheet_(UPDATE_SHEET, UPDATE_HEADERS);
    var now = nowIso_();
    var id = Utilities.getUuid();
    sh.getRange(sh.getLastRow() + 1, 1, 1, UPDATE_HEADERS.length)
      .setNumberFormat('@')
      .setValues([rowValues_(updateToRow_(id, u, now, now), UPDATE_HEADERS)]);
    closes = closesAxo(axo.Title, u.status);
    if (closes) setAxoState_(u.axoNumber, 'Closed');
  } finally {
    lock.releaseLock();
  }
  // Only as thread replies: top-level posts for every update would flood the channel.
  if (threadsOn_() && String(prop_('THREAD_QA_UPDATES')).toLowerCase() !== 'off') {
    var warn = postAboutAxoSafe_(u.axoNumber, qaUpdateMessage_(u, closes));
    var out = apiBootstrap(); if (warn) out.slackWarning = warn; return out;
  }
  return apiBootstrap();
}

function qaUpdateMessage_(u, closes) {
  var icon = /^Passed/.test(u.status) ? ':white_check_mark:' : /^Failed/.test(u.status) ? ':x:' :
    u.status === 'Blocked' || u.status === 'Urgent/High Prio' ? ':warning:' : ':memo:';
  var note = String(u.notes || '').trim();
  if (note.length > 600) note = note.slice(0, 600) + '…';
  var lines = [icon + ' *AXO ' + slackEsc_(u.axoNumber) + ' · ' + slackEsc_(u.status) + '* · ' + slackEsc_(u.qa) + ' · ' + slackEsc_(fmtDay_(u.shiftDate)) + ' ' + slackEsc_(u.shift) + ' shift'];
  if (note) lines.push('> ' + slackEsc_(note).replace(/\n/g, '\n> '));
  var links = (u.files || []).map(function (f) { return '<' + f.url + '|' + slackEsc_(f.name || 'Test file').replace(/[|<>]/g, '') + '>'; });
  if (links.length) lines.push(links.join(' · '));
  if (closes) lines.push('_AXO closed in the tracker._');
  return lines.join('\n');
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

/* ---------- assign / hand over ----------
   A QA sets who an AXO is assigned to (any QAs-tab names, or nobody). The
   AXO's AssignedQAs holds the current list; each change is a row in the
   Assignments tab so the history shows who moved it to whom. Newly added
   QAs are @mentioned in the AXO's thread in #endorsement-npd-qa. */
function assignmentFromRow_(r) {
  return { id: r.Id, axoNumber: r.AxoNumber, by: r.By, assignedTo: jsonList_(r.AssignedTo), note: r.Note, createdAt: r.CreatedAt };
}

function apiAssignAxo(axoNumber, by, names, note) {
  axoNumber = String(axoNumber || '').trim();
  by = String(by || '').trim();
  note = String(note || '').trim().slice(0, 2000);
  var roster = activeQas_().map(function (r) { return r.Name; });
  if (!by) throw new Error('Pick your name first.');
  var want = [];
  (Array.isArray(names) ? names : []).forEach(function (n) {
    n = String(n || '').trim();
    if (roster.indexOf(n) < 0) throw new Error(n + ' is not on the QAs tab.');
    if (want.indexOf(n) < 0) want.push(n);
  });
  var before = [], added = [];
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var row = readRows_(AXO_SHEET, AXO_HEADERS).filter(function (r) { return r.AxoNumber === axoNumber; })[0];
    if (!row) throw new Error('AXO ' + axoNumber + ' is not in the tracker.');
    before = jsonList_(row.AssignedQAs);
    if (before.join('|') === want.join('|') && !note) return apiBootstrap();
    added = want.filter(function (n) { return before.indexOf(n) < 0; });
    var now = nowIso_(), sh = sheet_(AXO_SHEET, AXO_HEADERS);
    sh.getRange(row._row, AXO_HEADERS.indexOf('AssignedQAs') + 1).setValue(want.length ? JSON.stringify(want) : '');
    sh.getRange(row._row, AXO_HEADERS.indexOf('UpdatedAt') + 1).setValue(now);
    var ash = sheet_(ASSIGN_SHEET, ASSIGN_HEADERS);
    ash.getRange(ash.getLastRow() + 1, 1, 1, ASSIGN_HEADERS.length).setNumberFormat('@').setValues([rowValues_({
      Id: Utilities.getUuid(), AxoNumber: axoNumber, By: by, AssignedTo: JSON.stringify(want), Note: note, CreatedAt: now
    }, ASSIGN_HEADERS)]);
  } finally {
    lock.releaseLock();
  }
  var warn = postAboutAxoSafe_(axoNumber, assignMessage_(axoNumber, by, before, want, added, note));
  var out = apiBootstrap(); if (warn) out.slackWarning = warn;
  return out;
}

function assignMessage_(axoNumber, by, before, want, added, note) {
  var head;
  if (!want.length) head = ':busts_in_silhouette: *AXO ' + slackEsc_(axoNumber) + '* is no longer assigned (cleared by ' + slackEsc_(by) + ')';
  else {
    var who = want.map(function (n) { return added.indexOf(n) >= 0 ? qaMention_(n) : slackEsc_(n); }).join(', ');
    var handed = before.length && !want.some(function (n) { return before.indexOf(n) >= 0; });
    head = ':busts_in_silhouette: *AXO ' + slackEsc_(axoNumber) + '* ' + (handed ? 'handed over to ' : 'assigned to ') + who +
      ' by ' + slackEsc_(by) + (handed ? ' (was ' + slackEsc_(before.join(', ')) + ')' : '');
  }
  return [head, note ? '> ' + slackEsc_(note).replace(/\n/g, '\n> ') : ''].filter(Boolean).join('\n');
}
