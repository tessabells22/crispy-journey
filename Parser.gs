/* ============================================================
   NPD QA AXO Tracker — shared AXO parser (pure functions)
   ------------------------------------------------------------
   ONE parser for both ingestion paths:
     • Slack sync  — message text from conversations.history
     • Copied text — a Slack post pasted into a test or the editor
   No Apps Script services are used here, so the file also runs
   under Node for tests (see tests/parser.test.js).
   ============================================================ */

/* Labels the "NPD Axo Assignment" workflow prints, mapped to model keys.
   Matched case-insensitively, ignoring bold or italic marks and a
   trailing colon. Longest labels first so "Axo Number" wins over "Axo". */
var AXO_FIELDS = [
  { key: 'axoLine',        labels: ['axo number', 'axo no', 'axo #', 'axo'] },
  { key: 'priority',       labels: ['priority'] },
  { key: 'link',           labels: ['link', 'axosoft link', 'axo link'] },
  { key: 'additionalInfo', labels: ['additional info', 'additional information', 'additional details'] },
  { key: 'raisedBy',       labels: ['raised by'] },
  { key: 'dueDate',        labels: ['due date', 'due'] },
  { key: 'client',         labels: ['client'] },
  { key: 'ticketNumber',   labels: ['ticket number', 'ticket no', 'ticket #', 'ticket'] }
];

/* Turn Slack mrkdwn into plain text a person would read.
   <https://x|label> -> https://x  (links keep the URL, the useful part)
   <mailto:a@b|a@b>  -> a@b
   <@U123|name>      -> @name ; <@U123> -> @U123 (resolved later if possible)
   <#C123|chan>      -> #chan ; &amp; &lt; &gt; unescaped. */
function cleanSlackText(text, userNames) {
  var names = userNames || {};
  var s = String(text == null ? '' : text);
  s = s.replace(/<@([A-Z0-9]+)(?:\|([^>]+))?>/g, function (_, id, label) {
    return '@' + (label || names[id] || id);
  });
  s = s.replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1');
  s = s.replace(/<!(here|channel|everyone)[^>]*>/g, '@$1');
  s = s.replace(/<mailto:([^|>]+)(?:\|[^>]+)?>/g, '$1');
  s = s.replace(/<(https?:\/\/[^|>]+)(?:\|[^>]*)?>/g, '$1');
  s = s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  s = s.replace(/\r\n?/g, '\n').replace(/ /g, ' ');
  return s;
}

/* Flatten Slack Block Kit blocks to text, for workflow posts whose
   top-level `text` is empty or a short fallback. */
function blocksToText(blocks) {
  var out = [];
  function walk(node) {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node !== 'object') return;
    if (node.type === 'text' && typeof node.text === 'string') { out.push(node.text); return; }
    if (node.type === 'link') { out.push(node.url || node.text || ''); return; }
    if (node.type === 'user') { out.push('<@' + node.user_id + '>'); return; }
    if (node.text && typeof node.text === 'object' && typeof node.text.text === 'string') {
      out.push(node.text.text); out.push('\n');
    }
    if (node.fields) { node.fields.forEach(function (f) { if (f && f.text) { out.push(f.text); out.push('\n'); } }); }
    if (node.elements) {
      walk(node.elements);
      if (node.type === 'rich_text_section' || node.type === 'rich_text_list' ||
          node.type === 'rich_text_preformatted' || node.type === 'rich_text_quote') out.push('\n');
    }
  }
  walk(blocks);
  return out.join('');
}

function stripMarks_(s) {
  return String(s).replace(/^[\s*_~>•\-]+|[\s*_~]+$/g, '');
}

/* Match a line that starts with a known label. Returns {key, rest} or null. */
function matchLabel_(line) {
  var bare = stripMarks_(line);
  var lower = bare.toLowerCase();
  for (var i = 0; i < AXO_FIELDS.length; i++) {
    var f = AXO_FIELDS[i];
    for (var j = 0; j < f.labels.length; j++) {
      var lab = f.labels[j];
      if (lower.indexOf(lab) !== 0) continue;
      var after = bare.slice(lab.length);
      // Label must end here, or be followed by ':' / whitespace / bold marks.
      var m = after.match(/^[\s*_]*(?::|\s-\s|\s*$|\s+)/);
      if (!m) continue;
      // "Axo" alone is only a label when a colon follows, to avoid eating
      // "Axo 15611 - ..." style lines where the number is the value anyway.
      var rest = after.slice(m[0].length);
      rest = rest.replace(/^[\s*_:]+/, '');
      return { key: f.key, rest: stripMarks_(rest) };
    }
  }
  return null;
}

/* Split "15611 - [Frontend] - Bug AXO: OTM: ..." into number + title. */
function splitAxoLine(line) {
  var s = stripMarks_(String(line || ''));
  var m = s.match(/#?\s*(\d{3,})\s*(?:[-–—:|]\s*)?([\s\S]*)$/);
  if (!m) return { axoNumber: '', title: s };
  return { axoNumber: m[1], title: stripMarks_(m[2] || '') };
}

/* Best-effort ISO date (YYYY-MM-DD) from what the workflow prints.
   Accepts 2026-11-20, 11/20/2026, Nov 20, 2026, 20 Nov 2026, "November 20th, 2026".
   Returns '' when it can't be sure; the raw text is always kept separately. */
function normalizeDueDate(raw) {
  var s = String(raw || '').trim();
  if (!s) return '';
  var MONTHS = { jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, sept:9, oct:10, nov:11, dec:12 };
  function iso(y, mo, d) {
    y = +y; mo = +mo; d = +d;
    if (y < 100) y += 2000;
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return '';
    return y + '-' + (mo < 10 ? '0' : '') + mo + '-' + (d < 10 ? '0' : '') + d;
  }
  var m;
  if ((m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/))) return iso(m[1], m[2], m[3]);
  if ((m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/))) return iso(m[3], m[1], m[2]); // US m/d/y
  if ((m = s.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/))) {
    var mo = MONTHS[m[1].slice(0, 4).toLowerCase()] || MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mo) return iso(m[3], mo, m[2]);
  }
  if ((m = s.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/))) {
    var mo2 = MONTHS[m[2].slice(0, 4).toLowerCase()] || MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mo2) return iso(m[3], mo2, m[1]);
  }
  return '';
}

/* Pull every "@X assigned to Axo N" out of some text.
   Returns [{ assignee, axoNumber }]. */
function parseAssignments(text, userNames) {
  var s = cleanSlackText(text, userNames);
  var out = [];
  var re = /@([^\n@]+?)\s+(?:has been\s+|was\s+|is\s+)?assigned\s+to\s+axo\s*(?:number|no\.?|#)?\s*#?\s*(\d{3,})/gi;
  var m;
  while ((m = re.exec(s))) {
    out.push({ assignee: stripMarks_(m[1]), axoNumber: m[2] });
  }
  return out;
}

/* Parse one AXO assignment post. Returns a model or null when the text
   has no AXO number. Unknown lines after a label are folded into that
   label's value, so multi-line "Additional Info" survives. */
function parseAxoPost(text, userNames) {
  var clean = cleanSlackText(text, userNames);
  var lines = clean.split('\n');
  var fields = {};
  var current = null;

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var hit = matchLabel_(line);
    if (hit && !(hit.key in fields)) {
      current = hit.key;
      fields[current] = hit.rest ? [hit.rest] : [];
      continue;
    }
    if (!current) continue;
    var t = stripMarks_(line);
    if (!t) continue;
    // Thread chatter copied along with a paste ends the post.
    if (/assigned\s+to\s+axo/i.test(t) || /^\d+\s+repl(y|ies)\b/i.test(t) || /^view thread$/i.test(t) ||
        /@(here|channel|everyone)\b/i.test(t) || /^please assign\b/i.test(t)) { current = null; continue; }
    // Single-value fields take one value line; only free text keeps folding.
    if (current === 'additionalInfo' || fields[current].length === 0) fields[current].push(t);
  }

  function val(k) { return fields[k] ? fields[k].join('\n').trim() : ''; }

  var axoLine = val('axoLine');
  // No labelled AXO line: fall back to the first "NNNNN - title" line in the post.
  if (!axoLine) {
    for (var k = 0; k < lines.length; k++) {
      var cand = stripMarks_(lines[k]);
      if (/^#?\d{4,}\s*[-–—:]\s*\S/.test(cand)) { axoLine = cand; break; }
    }
  }
  var split = splitAxoLine(axoLine.split('\n')[0]);
  if (!split.axoNumber) return null;
  var title = split.title;
  // Title wrapped onto following lines under the same label.
  var extra = axoLine.split('\n').slice(1).join(' ').trim();
  if (extra && !title) title = extra;

  var link = val('link');
  var urlMatch = link.match(/https?:\/\/\S+/);
  if (urlMatch) link = urlMatch[0];
  if (!link) {
    var axosoft = clean.match(/https?:\/\/[^\s>|]*axosoft[^\s>|]*/i);
    if (axosoft) link = axosoft[0];
  }

  var dueRaw = val('dueDate');
  var assignments = parseAssignments(text, userNames).filter(function (a) { return a.axoNumber === split.axoNumber; });

  return {
    axoNumber: split.axoNumber,
    title: title,
    priority: val('priority'),
    link: link,
    additionalInfo: val('additionalInfo'),
    raisedBy: val('raisedBy').replace(/^@/, ''),
    dueDateRaw: dueRaw,
    dueDate: normalizeDueDate(dueRaw),
    client: val('client'),
    ticketNumber: val('ticketNumber'),
    devAssignees: assignments.map(function (a) { return a.assignee; })
  };
}

/* Merge a freshly parsed AXO onto an existing record. Fields from the
   post overwrite only when the new value is non-empty, so a sparse
   paste never wipes data the Slack sync already filled in. Assignees
   are unioned. */
function mergeAxo(existing, incoming) {
  var out = {};
  var k;
  for (k in existing) out[k] = existing[k];
  for (k in incoming) {
    if (k === 'devAssignees') continue;
    if (incoming[k] !== '' && incoming[k] != null) out[k] = incoming[k];
  }
  var seen = {};
  out.devAssignees = [].concat(existing.devAssignees || [], incoming.devAssignees || []).filter(function (a) {
    var key = String(a).toLowerCase();
    if (!a || seen[key]) return false;
    seen[key] = true;
    return true;
  });
  return out;
}

/* Turn rows of the old NPD QA Endorsement Tracker's "Endorsements" sheet
   (Id, ShiftDate, Shift, QAResource, Payload, CreatedAt, UpdatedAt) into
   updates for this tracker. Each AXO line in an endorsement becomes one
   update; ids are stable ("legacy-…") so a re-run never duplicates.
   Non-AXO notes and shift-level file links have no AXO to attach to, so
   they are left out. The old "Not Tested" section is left out too (Tessa,
   2026-12-10): it lists AXOs nobody worked on, which is not an update. */
var LEGACY_STATUS = { 'Passed': 'Passed - Initial', 'Failed': 'Failed - Initial' };
var LEGACY_SECTIONS = ['workedOn', 'needsMonitoring', 'blocker', 'urgent'];
function legacyUpdatesFrom(rows) {
  var out = [];
  (rows || []).forEach(function (r) {
    var endId = String(r[0] || '').trim();
    if (!endId) return;
    var day = String(r[1] || '').match(/^(\d{4}-\d{2}-\d{2})/);
    if (!day) return;
    var payload = {};
    try { payload = JSON.parse(r[4] || '{}'); } catch (e) { return; }
    var sections = payload && typeof payload.sections === 'object' && payload.sections ? payload.sections : payload;
    LEGACY_SECTIONS.forEach(function (key) {
      var list = Array.isArray(sections[key]) ? sections[key] : [];
      list.forEach(function (e, i) {
        var m = String((e && e.axo) || '').match(/^\s*#?(\d{3,})/);
        if (!m || /^not tested$/i.test(String((e && e.status) || ''))) return;
        out.push({
          id: 'legacy-' + endId + '-' + key + '-' + i,
          axoNumber: m[1],
          qa: String(r[3] || '').trim(),
          shiftDate: day[1],
          shift: String(r[2] || 'Day').trim(),
          status: LEGACY_STATUS[e.status] || e.status || 'In Progress',
          notes: String(e.note || ''),
          files: [],
          createdAt: String(r[5] || ''),
          updatedAt: String(r[6] || r[5] || '')
        });
      });
    });
  });
  return out;
}

/* Newest update first: shift date, then shift (Night after Day), then save time. */
function latestUpdate(updates) {
  var rank = { Day: 0, Mid: 1, Night: 2 };
  return (updates || []).slice().sort(function (x, y) {
    return String(y.shiftDate).localeCompare(String(x.shiftDate)) ||
      (rank[y.shift] == null ? 3 : rank[y.shift]) - (rank[x.shift] == null ? 3 : rank[x.shift]) ||
      String(y.createdAt).localeCompare(String(x.createdAt));
  })[0] || null;
}

/* Closing rule: any AXO closes at "Passed - Develop/Deployment"; an AXO whose
   title is tagged [Backend] already closes at "Passed - Initial". */
function closesAxo(title, status) {
  if (status === 'Passed - Develop/Deployment') return true;
  return status === 'Passed - Initial' && /\[\s*back[\s-]?end\s*\]/i.test(String(title || ''));
}

/* ============================================================
   READY-FOR-QA SIGNALS
   A dev or BA tells QA an AXO is ready in one of three ways:
     • a reply in the AXO's #axo-assignments thread: "ready for testing in 1006"
       (Initial round, systems 1001-1009) or "8080 is updated" (Develop round,
       system 8080). A BA's "Okay to move to Develop" is only approval: the AXO
       is not on 8080 until it is deployed (Glenn/Tessa, 2026-12-15);
     • the workflow's "Please assign a tester" reply in that thread;
     • a deploy request in #npd-cloud-testing naming the AXO and the system,
       confirmed by a "this is deployed" (or "fyi @QA") reply.
   Keyword plus system-number rules; every hit keeps a link to its message.
   ============================================================ */
var INITIAL_SYSTEM_RE = /\b(100[1-9])\b/;
var DEVELOP_SYSTEM_RE = /\b8080\b/;
// Words that turn a ready-sounding line into a not-yet line or a question.
var NOT_READY_RE = /\b(not|isn'?t|aren'?t|wasn'?t|yet|requesting|request|can you|could you|pls deploy|please deploy|will|once|until|pending|waiting|blocked|failed|still)\b/i;
var READY_WORD_RE = /\b(ready|deployed|available|updated|good to test|ok(ay)? to test|go for (testing|qa)|you can (now )?test|can now test|for (qa|testing))\b/i;
var MOVE_TO_DEVELOP_RE = /\b(ok(ay)?|good|go|ready|clear(ed)?|approved?|safe|can)\b[^.\n?]{0,30}\b(move|moving|merge|merging|push|pushing|promote|proceed)\b[^.\n?]{0,20}\bdevelop\b/i;

function readyStageFor_(system) {
  if (DEVELOP_SYSTEM_RE.test(system)) return 'develop';
  if (INITIAL_SYSTEM_RE.test(system)) return 'initial';
  return '';
}

/* One thread reply -> { stage: 'initial'|'develop', system } or null. */
function parseReadySignal(text, userNames) {
  // Keep a link's label: Slack often turns "1006" into <http://1006|1006>.
  var s = cleanSlackText(String(text == null ? '' : text).replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2'), userNames).replace(/\s+/g, ' ').trim();
  if (!s || /\?\s*$/.test(s) || NOT_READY_RE.test(s)) return null;
  // "Okay to move to Develop" is the BA's go-ahead, not a deploy: wait for one.
  if (MOVE_TO_DEVELOP_RE.test(s) && !/\b(deployed|updated)\b/i.test(s)) return null;
  if (!READY_WORD_RE.test(s)) return null;
  var dev = s.match(DEVELOP_SYSTEM_RE);
  if (dev) return { stage: 'develop', system: '8080' };
  var ini = s.match(INITIAL_SYSTEM_RE);
  if (ini) return { stage: 'initial', system: ini[1] };
  return null;
}

/* The NPD Axo Assignment workflow's "Please assign a tester" thread reply.
   It says the AXO is ready but not which system, so the dev's own reply
   (usually a minute later) supplies that. */
function isAssignTesterPing(text) {
  return /please assign a tester/i.test(cleanSlackText(text));
}

/* AXO numbers named in a #npd-cloud-testing post: "AXO 15764 [2774] - ...",
   "bugfix/axo-15766", "AXO#15700". */
function axoNumbersIn(text) {
  var s = cleanSlackText(text), out = [], m, re = /\baxo[\s\-_#:]*(\d{4,6})\b/gi;
  while ((m = re.exec(s))) if (out.indexOf(m[1]) < 0) out.push(m[1]);
  return out;
}

/* Target system of a #npd-cloud-testing deploy request ("update 8080",
   "deploy ... to 1001"), or of the reply confirming it ("Deployed
   feature/axo-15792 to 1003 as well"). '' when none. */
function deployTargetSystem(text) {
  // URLs go first: a permalink's digits (p1797011309591069) are not a system.
  var s = cleanSlackText(text).replace(/https?:\/\/\S+/g, ' ');
  var dev = s.match(DEVELOP_SYSTEM_RE);
  if (dev) return '8080';
  var ini = s.match(INITIAL_SYSTEM_RE);
  return ini ? ini[1] : '';
}

/* A reply confirming the deploy: "this is deployed boss", "done", "updated",
   or the "fyi @Christopher - QA" hand-off. Not "will deploy later". */
function isDeployedReply(text) {
  var s = cleanSlackText(text).replace(/\s+/g, ' ').trim();
  if (!s || /\?\s*$/.test(s)) return false;
  if (/\b(not|isn'?t|yet|will|once|until|pending|failed|error)\b/i.test(s)) return false;
  return /\b(deployed|done|updated|completed|live)\b/i.test(s) || /\bfyi\b[^\n]*@/i.test(s);
}

/* #php-client-deployment-updates: the "Deployment Merge Request" GitLab
   workflow posts "@Dev requested approval from @Dev for merging into develop"
   with lines like "Axo 15786 Bug AXO: ..." or "Bugfix/axo 15766: ...".
   Its thread then gets "Merged", "Deployed to server, please test your
   changes" and often the dev's "@Ervin - QA for testing". A develop merge is
   a Develop round in 8080. Merges into quality (or anything else) don't count. */
function mergeRequestTarget(text) {
  return /\bmerging\s+into\s+develop\b/i.test(cleanSlackText(text)) ? '8080' : '';
}

/* A thread reply on a develop merge request that says it is merged or on
   the server: the bot's "Merged" reply, "Deployed to server, please test
   your changes", or the dev's "@QA for testing". */
function isMergeDeployedReply(text) {
  var s = cleanSlackText(text).replace(/\s+/g, ' ').trim();
  if (!s || /\?\s*$/.test(s)) return false;
  if (/\b(not|isn'?t|yet|will|once|until|pending|failed|error|revert(ed)?)\b/i.test(s)) return false;
  // The GitLab bot's "Merged, @Dev" reply: a develop merge is on 8080 from then on.
  // Devs often never click "Mark as deployed" or post "Deployed to server"
  // (AXO 15369 was tested after "Merged" alone), so the merge counts (Tessa, 2026-12-15).
  if (/^merged\b/i.test(s)) return true;
  s = s.replace(/clicked\s+\*?mark\s+as\s+\w+\*?/gi, ' ');
  return /\bdeployed\b|\bplease test\b|\b(for|ready for|ok to|good to) (qa|test(ing)?)\b/i.test(s);
}

function readinessLabel(stage, system) {
  if (stage === 'initial') return 'Ready: Initial' + (system ? ' · ' + system : '');
  if (stage === 'develop') return 'Ready: Develop · ' + (system || '8080');
  return 'Waiting on dev';
}

/* ============================================================
   QA UPDATES POSTED IN SLACK
   QAs often report in the AXO's #axo-assignments thread instead of the
   tracker: "Initial testing passed <test file>", "Deployment testing
   passed", "Retest failed", "develop testing in progress", "testing on
   hold". Only clear status lines count; questions, credential requests and
   chatter ("Checking boss", "Test file updated") are skipped.
   Returns { status } (a tracker status) or null.
   ============================================================ */
var QA_DEVELOP_RE = /(^|[^a-z])(deploy(ment)?|develop|quality|8080)(?![a-z])/i;
var QA_INITIAL_RE = /(^|[^a-z])(initial|backend)(?![a-z])/i;
function parseQaSlackUpdate(text) {
  // Link labels stay (test-file names like "QUALITY_AXO 15777" say the round); URLs and @mentions go.
  var s = cleanSlackText(String(text == null ? '' : text).replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, ' $2 '))
    .replace(/https?:\/\/\S+/g, ' ').replace(/@\S+(\s+-\s+\w+)?/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s || /\?\s*$/.test(s)) return null;
  // Look at the opening of the message, where QAs put the status.
  var head = s.slice(0, 160);
  if (!/\b(re)?test(ing|ed)?\b|\btest file\b/i.test(head)) return null;
  if (/\b(please|pls|pa)\s*review\b|\bendors(e|ing)\b|\bcan you\b|\bpwede\b/i.test(head)) return null;
  // "(failed scenarios will be addressed later)", "retested the failed scenario, passed": not a fail.
  var verdict = head.replace(/\([^)]*\)/g, ' ').replace(/\bfail(ed|ing)?\s+(scenarios?|cases?|items?|steps?)\b/gi, ' ');
  var develop = QA_DEVELOP_RE.test(head) && !QA_INITIAL_RE.test(head);
  if (/\bfail(ed|s|ing)?\b/i.test(verdict)) return { status: develop ? 'Failed - Develop/Deployment' : 'Failed - Initial' };
  if (/\bpas+ed\b|\bpasses\b|\bpass\b/i.test(verdict)) {
    if (/\bnot\s+pas/i.test(verdict)) return null;
    return { status: develop ? 'Passed - Develop/Deployment' : 'Passed - Initial' };
  }
  if (/\bon[\s-]?hold\b|\bblocked\b|\bblocker\b/i.test(verdict)) return { status: 'Blocked' };
  if (/\bin[\s-]?progress\b|\bstarted\b|\bon[\s-]?going\b|\bcontinu/i.test(verdict)) return { status: 'In Progress' };
  return null;
}

/* Tracker shift date + shift for a Slack reply at `iso` by a QA whose
   usual shift is `qaShift` ('' = whichever shift was on). Night runs
   10 PM-7 AM Manila, so a 2 AM Night reply belongs to the day before. */
function qaShiftFor(iso, qaShift) {
  var d = new Date(iso);
  var m = new Date(d.getTime() + 8 * 3600000); // Manila clock in UTC fields
  var h = m.getUTCHours();
  // The QA's own shift when the reply falls in it (give or take 2 hours for
  // early starts and overtime), else whichever shift was on at the time.
  var win = { Day: [3, 16], Mid: [11, 24], Night: [20, 9] }[qaShift];
  var inWin = win && (win[0] < win[1] ? h >= win[0] && h < win[1] : h >= win[0] || h < win[1]);
  var shift = inWin ? qaShift : h >= 22 || h < 5 ? 'Night' : h >= 14 ? 'Mid' : 'Day';
  if (shift === 'Night' && h < 12) m = new Date(m.getTime() - 86400000);
  return { shiftDate: m.toISOString().slice(0, 10), shift: shift };
}

/* Links in a Slack reply as tracker files: [{ name, url }]. */
function slackLinks(text) {
  var out = [], m, re = /<(https?:\/\/[^|>]+)(?:\|([^>]*))?>/g, s = String(text || '');
  while ((m = re.exec(s))) {
    var url = m[1].replace(/&amp;/g, '&');
    if (out.some(function (f) { return f.url === url; })) continue;
    out.push({ name: String(m[2] || 'Test file').replace(/&amp;/g, '&').slice(0, 200), url: url });
  }
  return out;
}

/* Node export for tests; ignored by Apps Script. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    cleanSlackText: cleanSlackText, blocksToText: blocksToText, splitAxoLine: splitAxoLine,
    normalizeDueDate: normalizeDueDate, parseAssignments: parseAssignments,
    parseAxoPost: parseAxoPost, mergeAxo: mergeAxo,
    legacyUpdatesFrom: legacyUpdatesFrom, latestUpdate: latestUpdate, closesAxo: closesAxo,
    parseReadySignal: parseReadySignal, isAssignTesterPing: isAssignTesterPing, axoNumbersIn: axoNumbersIn,
    deployTargetSystem: deployTargetSystem, isDeployedReply: isDeployedReply, mergeRequestTarget: mergeRequestTarget, isMergeDeployedReply: isMergeDeployedReply, readinessLabel: readinessLabel,
    parseQaSlackUpdate: parseQaSlackUpdate, qaShiftFor: qaShiftFor, slackLinks: slackLinks
  };
}
