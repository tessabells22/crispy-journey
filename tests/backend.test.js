/* Run: node tests/backend.test.js */
const assert = require('assert');
const { loadGas } = require('./fake-gas');

let n = 0;
function addAxo(g, text) { return plain(g.ctx.upsertAxos_([g.ctx.parseAxoPost(text)], 'slack')); }
function t(name, fn) { fn(); n++; console.log('ok -', name); }
const plain = (x) => JSON.parse(JSON.stringify(x));

const post = (num, extra = '') => `*Axo Number*\n${num} - [Frontend] - Bug AXO: Thing ${num}\n*Priority*\nHigh\n*Link*\n<https://x.axosoft.com/${num}>\n*Raised By*\n<@U1>\n*Due Date*\n2026-11-20\n*Client*\nAcme\n*Ticket Number*\nT-${num}${extra}`;

function slackFake(messages, replies = {}) {
  return (url) => {
    const u = new URL(url);
    const m = u.pathname.split('/').pop();
    if (m === 'conversations.history') return { body: { ok: true, messages } };
    if (m === 'conversations.replies') return { body: { ok: true, messages: [{ ts: u.searchParams.get('ts') }].concat(replies[u.searchParams.get('ts')] || []) } };
    if (m === 'users.info') return { body: { ok: true, user: { profile: { display_name: { U1: 'Maria', U2: 'Dev Dan' }[u.searchParams.get('user')] || 'Someone' } } } };
    return { body: { ok: false, error: 'unknown_method' } };
  };
}

t('Slack sync adds AXOs, resolves names, reads assignee replies, de-dupes', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'xoxp-test', SLACK_CHANNEL_ID: 'G1' } });
  g.setFetch(slackFake([
    { ts: '1763000000.000100', text: post(15611), reply_count: 1 },
    { ts: '1763000100.000100', text: 'random chatter' },
    { ts: '1763000200.000100', text: post(15611) } // duplicate post
  ], { '1763000000.000100': [{ ts: '1763000050.1', text: '<@U2> assigned to Axo 15611 - [Frontend] - Bug AXO: Thing' }] }));
  g.ctx.syncSlack();
  const b = plain(g.ctx.apiBootstrap());
  assert.strictEqual(b.axos.length, 1);
  const a = b.axos[0];
  assert.strictEqual(a.axoNumber, '15611');
  assert.strictEqual(a.raisedBy, 'Maria');
  assert.deepStrictEqual(a.devAssignees, ['Dev Dan']);
  assert.strictEqual(a.source, 'slack');
  assert.strictEqual(a.slackTs, '1763000000.000100');
  assert.strictEqual(b.slack.lastSync.added, 1);
  // second run: nothing new
  g.ctx.syncSlack();
  assert.strictEqual(plain(g.ctx.apiBootstrap()).axos.length, 1);
});

t('sync errors are recorded, not thrown', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1' } });
  g.setFetch(() => ({ body: { ok: false, error: 'not_in_channel' } }));
  g.ctx.syncSlack();
  assert.match(plain(g.ctx.apiBootstrap()).slack.lastError.error, /not_in_channel/);
});

t('a repeat post merges blanks without duplicating', () => {
  const g = loadGas();
  const r1 = addAxo(g, 'Axo Number: 15700 - Bug AXO: Repeat me\nPriority: Low');
  assert.strictEqual(r1.added.length, 1);
  const r2 = addAxo(g, 'Axo Number: 15700 - Bug AXO: Repeat me\nClient: Globex');
  assert.ok(r2.updated.length === 1 && !r2.added.length);
  const axos = plain(g.ctx.apiBootstrap()).axos;
  assert.strictEqual(axos.length, 1);
  assert.strictEqual(axos[0].priority, 'Low');
  assert.strictEqual(axos[0].client, 'Globex');
});

t('Paste AXO is removed from the server API', () => {
  const g = loadGas();
  assert.strictEqual(typeof g.ctx.apiPasteAxo, 'undefined');
  assert.strictEqual(typeof g.ctx.apiParseAxo, 'undefined');
});

t('updates: validate, keep history, auto-close, reopen, edit, delete', () => {
  const g = loadGas();
  addAxo(g, 'Axo Number: 15800 - Bug AXO: Close me');
  const base = { axoNumber: '15800', qa: 'Ley', shiftDate: '2026-11-13', shift: 'Day', status: 'In Progress', notes: 'started', files: [{ name: 'TC', url: 'https://drive.google.com/x' }, { name: 'bad', url: 'javascript:alert(1)' }] };
  assert.throws(() => g.ctx.apiAddUpdate(Object.assign({}, base, { status: 'Nope' })), /status/);
  assert.throws(() => g.ctx.apiAddUpdate(Object.assign({}, base, { axoNumber: '1' })), /not in the tracker/);
  let b = plain(g.ctx.apiAddUpdate(base));
  assert.strictEqual(b.updates.length, 1);
  assert.deepStrictEqual(b.updates[0].files, [{ name: 'TC', url: 'https://drive.google.com/x' }]);
  b = plain(g.ctx.apiAddUpdate(Object.assign({}, base, { qa: 'Carla', status: 'Passed - Develop/Deployment' })));
  assert.strictEqual(b.updates.length, 2);
  assert.strictEqual(b.axos[0].state, 'Closed');
  b = plain(g.ctx.apiSetAxoState('15800', 'Active'));
  assert.strictEqual(b.axos[0].state, 'Active');
  const id = b.updates[0].id;
  b = plain(g.ctx.apiEditUpdate(id, Object.assign({}, base, { notes: 'edited' })));
  assert.strictEqual(b.updates.filter(u => u.id === id)[0].notes, 'edited');
  b = plain(g.ctx.apiDeleteUpdate(id));
  assert.strictEqual(b.updates.length, 1);
});

t('re-sync never reopens a closed AXO', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1' } });
  g.setFetch(slackFake([{ ts: '1763000000.1', text: post(15900) }]));
  g.ctx.syncSlack();
  g.ctx.apiSetAxoState('15900', 'Closed');
  g.props.SLACK_LAST_TS = '';
  g.ctx.syncSlack();
  assert.strictEqual(plain(g.ctx.apiBootstrap()).axos[0].state, 'Closed');
});

t('closeImportedAxos closes overdue untouched AXOs only', () => {
  const g = loadGas();
  addAxo(g, 'Axo Number: 1001 - Old\nDue Date: 2020-01-01');
  addAxo(g, 'Axo Number: 1002 - Old but worked\nDue Date: 2020-01-01');
  addAxo(g, 'Axo Number: 1003 - Future\nDue Date: 2099-01-01');
  g.ctx.apiAddUpdate({ axoNumber: '1002', qa: 'Ley', shiftDate: '2026-11-13', shift: 'Day', status: 'In Progress', notes: '', files: [] });
  assert.strictEqual(g.ctx.closeImportedAxos('2026-11-14'), 1);
  const st = Object.fromEntries(plain(g.ctx.apiBootstrap()).axos.map(a => [a.axoNumber, a.state]));
  assert.deepStrictEqual(st, { '1001': 'Closed', '1002': 'Active', '1003': 'Active' });
  assert.strictEqual(g.ctx.closeAllImportedAxos(), 1);
});

t('syncSlack waits SYNC_EVERY_MIN between runs', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', SYNC_EVERY_MIN: '3' } });
  let calls = 0;
  g.setFetch((url) => { if (/conversations.history/.test(url)) calls++; return slackFake([])(url); });
  g.ctx.syncSlack(); g.ctx.syncSlack();
  assert.strictEqual(calls, 1);
  g.props.SLACK_LAST_SYNC = JSON.stringify({ at: new Date(Date.now() - 181000).toISOString() });
  g.ctx.syncSlack();
  assert.strictEqual(calls, 2);
});

t('importEndorsementHistory copies old AXO lines, re-runs safely, fixes open/closed', () => {
  const OLD = '1WSI1MeqS421MSfTvh2HewJtBi9HVMKcib4EHJOCu8s0';
  const row = (id, day, shift, qa, sections, at) => [id, day, shift, qa, JSON.stringify({ sections, fileRefs: [] }), at, at];
  const g = loadGas({ external: { [OLD]: { Endorsements: [
    ['Id', 'ShiftDate', 'Shift', 'QAResource', 'Payload', 'CreatedAt', 'UpdatedAt'],
    row('e1', '2026-11-10', 'Day', 'Norma', { workedOn: [{ axo: '2001', status: 'Passed', note: 'ok' }, { axo: '9999', status: 'In Progress' }], nonAxo: [{ note: 'x' }] }, '2026-11-10T02:00:00.000Z'),
    row('e2', '2026-11-11', 'Night', 'Ervin', { workedOn: [{ axo: '2002 (formerly 1)', status: 'Passed - Develop/Deployment', note: '' }], blocker: [{ axo: '2003', status: 'Blocked', note: 'env down' }] }, '2026-11-11T15:00:00.000Z')
  ] } } });
  ['2001', '2002', '2003'].forEach(nm => addAxo(g, 'Axo Number: ' + nm + ' - T\nDue Date: 2020-01-01'));
  g.ctx.apiSetAxoState('2003', 'Closed'); // e.g. auto-closed as overdue
  const r = plain(g.ctx.importEndorsementHistory());
  assert.strictEqual(r.updatesAdded, 3);
  assert.deepStrictEqual(r.notInTracker, ['9999']);
  assert.strictEqual(r.closed, 1);   // 2002 passed develop/deployment
  assert.strictEqual(r.reopened, 1); // 2003 is blocked, back to active
  const b = plain(g.ctx.apiBootstrap());
  const st = Object.fromEntries(b.axos.map(a => [a.axoNumber, a.state]));
  assert.deepStrictEqual(st, { '2001': 'Active', '2002': 'Closed', '2003': 'Active' });
  const u = b.updates.filter(x => x.axoNumber === '2001')[0];
  assert.strictEqual(u.status, 'Passed - Initial');
  assert.strictEqual(u.qa, 'Norma');
  assert.strictEqual(u.createdAt, '2026-11-10T02:00:00.000Z');
  assert.strictEqual(plain(g.ctx.importEndorsementHistory()).updatesAdded, 0);
});

t('[Backend] AXOs close at Passed - Initial; closePassedAxos sweeps old ones', () => {
  const g = loadGas();
  addAxo(g, 'Axo Number: 3001 - [Backend] - API thing');
  addAxo(g, 'Axo Number: 3002 - [Frontend] - UI thing');
  addAxo(g, 'Axo Number: 3003 - [Backend] - Older thing');
  const up = (num, status) => ({ axoNumber: num, qa: 'Ley', shiftDate: '2026-11-13', shift: 'Day', status, notes: '', files: [] });
  // simulate an old Passed - Initial on 3003 written before the rule existed
  const sh = g.ss.getSheetByName('Updates') || g.ss.insertSheet('Updates');
  g.ctx.apiAddUpdate(up('3003', 'In Progress'));
  const rows = sh.dump(); rows[rows.length - 1][5] = 'Passed - Initial'; sh.getRange(rows.length, 6).setValue('Passed - Initial');
  let b = plain(g.ctx.apiAddUpdate(up('3001', 'Passed - Initial')));
  b = plain(g.ctx.apiAddUpdate(up('3002', 'Passed - Initial')));
  let st = Object.fromEntries(b.axos.map(a => [a.axoNumber, a.state]));
  assert.deepStrictEqual(st, { '3001': 'Closed', '3002': 'Active', '3003': 'Active' });
  assert.deepStrictEqual(plain(g.ctx.closePassedAxos()), ['3003']);
  st = Object.fromEntries(plain(g.ctx.apiBootstrap()).axos.map(a => [a.axoNumber, a.state]));
  assert.strictEqual(st['3003'], 'Closed');
});

t('bootstrap gives a Slack thread base from auth.test', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1' } });
  g.setFetch((url) => /auth.test/.test(url) ? { body: { ok: true, url: 'https://acme.slack.com/' } } : slackFake([])(url));
  assert.strictEqual(g.ctx.apiBootstrap().slack.threadBase, 'https://acme.slack.com/archives/G1/p');
});

t('new AXOs from sync are posted to the notify webhook, backfill is not', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X' } });
  const posts = [];
  const now = (Date.now() / 1000).toFixed(6), old = (Date.now() / 1000 - 10 * 86400).toFixed(6);
  g.setFetch((url, o) => {
    if (/hooks.slack.com/.test(url)) { posts.push(JSON.parse(o.payload).text); return { code: 200, body: 'ok' }; }
    if (/auth.test/.test(url)) return { body: { ok: true, url: 'https://acme.slack.com/' } };
    return slackFake([{ ts: now, text: post(16001) }, { ts: old, text: post(16002) }])(url);
  });
  g.ctx.syncSlack();
  assert.strictEqual(posts.length, 1);
  assert.ok(/New AXO 16001/.test(posts[0]) && /HIGH/.test(posts[0]) && /archives\/G1\/p/.test(posts[0]));
  g.props.SLACK_LAST_TS = '';
  g.ctx.syncSlack(); // nothing new
  g.ctx.backfillSlack(30);
  assert.strictEqual(posts.length, 1);
});

t('bootstrap returns each QA\'s usual shift', () => {
  const g = loadGas();
  g.ctx.setupSheets();
  const sh = g.ss.getSheetByName('QAs');
  sh.getRange(2, 1, 3, 3).setValues([['Tessa', '', 'Night'], ['EJ', '', 'day'], ['Aaron', '', '']]);
  assert.deepStrictEqual(plain(g.ctx.apiBootstrap().qaShifts), { Tessa: 'Night', EJ: 'Day' });
});

t('handover message lists only still-open AXOs from that shift and posts via webhook', () => {
  const g = loadGas({ props: { SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/x' } });
  [15744, 15745, 15746].forEach((num) => addAxo(g, post(num)));
  const up = (axoNumber, status, notes, shift = 'Day', shiftDate = '2026-12-03') =>
    g.ctx.apiAddUpdate({ axoNumber: String(axoNumber), qa: 'Tessa', shiftDate, shift, status, notes });
  up(15744, 'Passed - Initial', '');
  up(15744, 'Failed - Develop/Deployment', 'Scenario 2: consignee <mapped> as importer');
  up(15745, 'Passed - Develop/Deployment', 'all good');       // closes
  up(15746, 'Blocked', 'waiting on dev', 'Mid');              // other shift
  const m = plain(g.ctx.apiHandoverPreview('2026-12-03', 'Day'));
  assert.strictEqual(m.open, 1);
  assert.strictEqual(m.updated, 2);
  assert.strictEqual(m.posted, null);
  assert.match(m.text, /Shift handover, Day shift Dec 3, 2026/);
  assert.match(m.text, /<https:\/\/x\.axosoft\.com\/15744\|15744>\* · HIGH · Failed - Develop\/Deployment · Due Nov 20/);
  assert.match(m.text, /_Tessa:_ Scenario 2: consignee &lt;mapped&gt; as importer/);
  assert.doesNotMatch(m.text, /15745|15746/);
  let sent;
  g.setFetch((url, o) => { sent = { url, body: JSON.parse(o.payload) }; return { code: 200, body: 'ok' }; });
  const rec = plain(g.ctx.apiPostHandover('2026-12-03', 'Day', 'Tessa'));
  assert.strictEqual(sent.url, 'https://hooks.slack.com/services/T/B/x');
  assert.match(sent.body.text, /Posted by Tessa from the tracker/);
  assert.strictEqual(rec.by, 'Tessa');
  assert.strictEqual(plain(g.ctx.apiHandoverPreview('2026-12-03', 'Day')).posted.by, 'Tessa');
  assert.throws(() => g.ctx.apiPostHandover('2026-12-03', 'Day', ''), /name/);
  assert.throws(() => g.ctx.apiHandoverPreview('bad', 'Day'), /shift/);
});

t('handover post explains missing chat:write and missing setup', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'xoxp', SLACK_NOTIFY_CHANNEL: 'C1' } });
  g.setFetch(() => ({ body: { ok: false, error: 'missing_scope' } }));
  assert.throws(() => g.ctx.apiPostHandover('2026-12-03', 'Night', 'Tessa'), /chat:write/);
  const g2 = loadGas();
  assert.throws(() => g2.ctx.apiPostHandover('2026-12-03', 'Night', 'Tessa'), /SLACK_NOTIFY_WEBHOOK/);
});

function readyFake(posts, history, replies, cloud = {}) {
  return (url, o) => {
    if (/hooks.slack.com/.test(url)) { posts.push(JSON.parse(o.payload).text); return { code: 200, body: 'ok' }; }
    const u = new URL(url);
    const m = u.pathname.split('/').pop();
    const ch = u.searchParams.get('channel');
    if (m === 'auth.test') return { body: { ok: true, url: 'https://acme.slack.com/' } };
    if (m === 'users.info') return { body: { ok: true, user: { profile: { display_name: { U1: 'Maria', U2: 'Alfred - NPD', U3: 'Norma - QA', U4: 'Matt - NPD' }[u.searchParams.get('user')] || 'Someone' } } } };
    if (m === 'conversations.history') return { body: { ok: true, messages: ch === 'C9' ? (cloud.history || []) : ch === 'G7' ? (cloud.php || []) : history() } };
    if (m === 'conversations.replies') {
      const src = ch === 'C9' || ch === 'G7' ? (cloud.replies || {}) : replies;
      return { body: { ok: true, messages: [{ ts: u.searchParams.get('ts') }].concat(src[u.searchParams.get('ts')] || []) } };
    }
    return { body: { ok: false, error: 'unknown_method' } };
  };
}
const ts = (minsAgo) => (Date.now() / 1000 - minsAgo * 60).toFixed(6);

t('ready-for-QA: first run records silently, then a dev reply posts once to the QA channel', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X' } });
  const posts = [];
  const parent = ts(600), oldParent = ts(700);
  const replies = { [oldParent]: [{ ts: ts(690), user: 'U2', text: 'ready for testing in 1004' }] };
  let history = [{ ts: oldParent, text: post(16100), reply_count: 1, latest_reply: replies[oldParent][0].ts }];
  g.setFetch(readyFake(posts, () => history, replies));
  g.ctx.syncSlack(); // first run: records 16100 as ready, posts only the new-AXO message
  let a = plain(g.ctx.apiBootstrap()).axos.find((x) => x.axoNumber === '16100');
  assert.strictEqual(a.readiness, 'initial'); assert.strictEqual(a.readySystem, '1004');
  assert.ok(!posts.some((p) => /is ready for/.test(p)));
  assert.ok(g.props.READY_INIT);

  // New AXO; a QA chats, then the workflow ping and the dev's reply arrive.
  replies[parent] = [
    { ts: ts(5), user: 'U3', text: 'testing in 1006 now' },
    { ts: ts(4), user: 'U1', text: 'Please assign a tester <@U3>' },
    { ts: ts(3), user: 'U2', text: 'ready for testing in <http://1006|1006>.' }
  ];
  history = history.concat([{ ts: parent, text: post(16101), reply_count: 3, latest_reply: replies[parent][2].ts }]);
  g.ctx.syncSlack();
  let ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 1, ready.join('\n---\n'));
  assert.ok(/AXO 16101 is ready for Initial testing in 1006/.test(ready[0]) && /Alfred - NPD/.test(ready[0]) && /See the message/.test(ready[0]) && /thread_ts=/.test(ready[0]));
  g.ctx.syncSlack(); // nothing new
  assert.strictEqual(posts.filter((p) => /is ready for/.test(p)).length, 1);

  // Initial passes, BA says ok to move to Develop: not deployed yet, so no post (AXO 15792).
  g.ctx.apiAddUpdate({ axoNumber: '16101', qa: 'Norma', shiftDate: '2026-12-08', shift: 'Day', status: 'Passed - Initial', notes: '' });
  replies[parent].push({ ts: ts(2), user: 'U1', text: 'Okay to move to Develop' });
  history[1].latest_reply = replies[parent][3].ts; history[1].reply_count = 4;
  g.ctx.syncSlack();
  assert.strictEqual(posts.filter((p) => /is ready for/.test(p)).length, 1);
  // The dev deploys to 8080 -> second post naming the QA.
  replies[parent].push({ ts: ts(1), user: 'U2', text: '8080 is updated' });
  history[1].latest_reply = replies[parent][4].ts; history[1].reply_count = 5;
  g.ctx.syncSlack();
  ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 2);
  assert.ok(/AXO 16101 is ready for Develop testing in 8080/.test(ready[1]) && /Tested earlier by Norma/.test(ready[1]));
  a = plain(g.ctx.apiBootstrap()).axos.find((x) => x.axoNumber === '16101');
  assert.strictEqual(a.readiness, 'develop');
  assert.ok(/archives\/G1\/p/.test(a.readySource));
});

t('ready-for-QA: a workflow ping alone waits for the dev reply, then posts without a system', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  const posts = [], parent = ts(60);
  const replies = { [parent]: [{ ts: ts(2), user: 'U1', text: 'Please assign a tester <@U3>' }] };
  const history = [{ ts: parent, text: post(16200), reply_count: 1, latest_reply: replies[parent][0].ts }];
  g.setFetch(readyFake(posts, () => history, replies));
  g.ctx.syncSlack();
  assert.ok(!posts.some((p) => /is ready for/.test(p)));
  replies[parent][0].ts = ts(15); history[0].latest_reply = replies[parent][0].ts; // now older than the wait
  g.ctx.syncSlack();
  const ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 1);
  assert.ok(/AXO 16200 is ready for Initial testing\*/.test(ready[0]), ready[0]);
});

t('ready-for-QA: after Initial passed, the workflow ping alone is not a Develop deploy', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  const posts = [], parent = ts(60);
  const replies = { [parent]: [] };
  const history = [{ ts: parent, text: post(16210), reply_count: 0 }];
  g.setFetch(readyFake(posts, () => history, replies));
  g.ctx.syncSlack();
  g.ctx.apiAddUpdate({ axoNumber: '16210', qa: 'Norma', shiftDate: '2026-12-08', shift: 'Day', status: 'Passed - Initial', notes: '' });
  replies[parent].push({ ts: ts(15), user: 'U1', text: 'Please assign a tester <@U3>' });
  history[0].reply_count = 1; history[0].latest_reply = ts(15);
  g.ctx.syncSlack();
  assert.ok(!posts.some((p) => /is ready for/.test(p)), posts.join('\n'));
  replies[parent].push({ ts: ts(5), user: 'U2', text: '8080 is updated' });
  history[0].reply_count = 2; history[0].latest_reply = ts(5);
  g.ctx.syncSlack();
  const ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 1);
  assert.ok(/AXO 16210 is ready for Develop testing in 8080/.test(ready[0]), ready[0]);
});

t('ready-for-QA: #npd-cloud-testing counts once the deploy is confirmed, and reports missing scope', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', CLOUD_TESTING_CHANNEL_ID: 'C9', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  const posts = [];
  const history = [{ ts: ts(300), text: post(15764) }];
  const req = ts(200);
  const cloud = { history: [{ ts: req, user: 'U1', text: 'hi boss requesting to update 8080. Thank you\n```AXO 15764 [2774] - [Frontend] - Bug AXO- Hazmat```', reply_count: 0 }], replies: {} };
  g.setFetch(readyFake(posts, () => history, {}, cloud));
  g.ctx.syncSlack();
  assert.ok(!posts.some((p) => /is ready for/.test(p))); // request alone is not ready
  cloud.replies[req] = [{ ts: ts(10), user: 'U4', text: 'this is deployed boss <@U1>' }, { ts: ts(9), user: 'U1', text: 'fyi <@U3>' }];
  cloud.history[0].reply_count = 2; cloud.history[0].latest_reply = cloud.replies[req][1].ts;
  g.ctx.syncSlack();
  let ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 1);
  assert.ok(/AXO 15764 is ready for Develop testing in 8080/.test(ready[0]) && /Matt - NPD/.test(ready[0]) && /archives\/C9\/p/.test(ready[0]));
  g.ctx.syncSlack();
  assert.strictEqual(posts.filter((p) => /is ready for/.test(p)).length, 1);

  const g2 = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', CLOUD_TESTING_CHANNEL_ID: 'C9' } });
  g2.setFetch((url) => /C9/.test(url) ? { body: { ok: false, error: 'missing_scope' } } : slackFake([])(url));
  g2.ctx.syncSlack();
  assert.match(g2.props.CLOUD_LAST_ERROR, /channels:history/);
  assert.ok(!g2.props.SLACK_LAST_ERROR);
});

t('ready-for-QA: a #npd-cloud-testing reply naming its own system wins over the request (AXO 15792)', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', CLOUD_TESTING_CHANNEL_ID: 'C9', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  const posts = [];
  const history = [{ ts: ts(300), text: post(15792) }];
  const req = ts(200);
  const cloud = { history: [{ ts: req, user: 'U1', text: 'requesting to update 8080 ```AXO 15792 [2774] - [Frontend] - UPS Trade Direct```', reply_count: 1, latest_reply: ts(10) }],
    replies: { [req]: [{ ts: ts(10), user: 'U4', text: 'Boss <@U1> fyi, Deployed `feature/axo-15792` to 1003 as well, <https://erp-is.slack.com/archives/C092DNB79A9/p1797011309591069>' }] } };
  g.setFetch(readyFake(posts, () => history, {}, cloud));
  g.ctx.syncSlack();
  const ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 1);
  assert.ok(/AXO 15792 is ready for Initial testing in 1003/.test(ready[0]), ready[0]);
});

t('ready-for-QA: closed AXOs are ignored and a re-deploy after a fail posts again', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  const posts = [], p1 = ts(100), p2 = ts(90);
  const replies = { [p1]: [{ ts: ts(50), user: 'U2', text: 'deployed to 1003' }], [p2]: [{ ts: ts(50), user: 'U2', text: 'deployed to 1003' }] };
  const history = [{ ts: p1, text: post(16301), reply_count: 1, latest_reply: replies[p1][0].ts }, { ts: p2, text: post(16302) }];
  g.setFetch(readyFake(posts, () => history, replies));
  g.ctx.syncSlack();
  assert.strictEqual(posts.filter((p) => /is ready for/.test(p)).length, 1);
  g.ctx.apiAddUpdate({ axoNumber: '16301', qa: 'Norma', shiftDate: '2026-12-08', shift: 'Day', status: 'Failed - Initial', notes: 'still broken' });
  replies[p1].push({ ts: ts(1), user: 'U2', text: 'fixed, ready for testing in 1003' });
  history[0].latest_reply = replies[p1][1].ts;
  // 16302 gets closed before its reply shows up.
  g.ctx.apiAddUpdate({ axoNumber: '16302', qa: 'Norma', shiftDate: '2026-12-08', shift: 'Day', status: 'Passed - Develop/Deployment', notes: '' });
  history[1].reply_count = 1; history[1].latest_reply = replies[p2][0].ts;
  g.ctx.syncSlack();
  const ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 2);
  assert.ok(ready.every((p) => /16301/.test(p)));
});

t('thread replies are read at most REPLY_FETCH_MAX per run, newest first, the rest next run', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', REPLY_FETCH_MAX: '2', READY_INIT: 'yes' } });
  let calls = 0;
  const msgs = [16401, 16402, 16403].map((num, i) => ({ ts: ts(100 - i), text: post(num), reply_count: 1, latest_reply: ts(50 - i) }));
  const replies = {}; msgs.forEach((m) => { replies[m.ts] = [{ ts: m.latest_reply, user: 'U2', text: 'deployed to 1005' }]; });
  const fake = readyFake([], () => msgs.slice().reverse(), replies);
  g.setFetch((url, o) => { if (/conversations.replies/.test(url)) calls++; return fake(url, o); });
  g.ctx.syncSlack();
  assert.strictEqual(calls, 2);
  let axos = plain(g.ctx.apiBootstrap()).axos;
  assert.deepStrictEqual(axos.filter((a) => a.readiness).map((a) => a.axoNumber).sort(), ['16402', '16403']);
  g.props.SLACK_LAST_SYNC = '';
  g.ctx.syncSlack();
  assert.strictEqual(calls, 3);
  axos = plain(g.ctx.apiBootstrap()).axos;
  assert.strictEqual(axos.filter((a) => a.readiness).length, 3);
});

t('ready posts @mention the QAs on the current shift, Slack IDs matched from names the sync has seen', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  g.ctx.setupSheets();
  const on = Array.from(g.ctx.shiftsOnNow_());
  const shift = on[0];
  const other = ['Day', 'Mid', 'Night'].filter((x) => on.indexOf(x) < 0)[0];
  g.ss.getSheetByName('QAs').getRange(2, 1, 4, 4).setValues([
    ['Norma', 'TRUE', shift, ''], ['Glenn', 'TRUE', shift, ''], ['EJ', 'TRUE', other, ''], ['Aaron', 'TRUE', shift, 'UAARON']]);
  const posts = [], parent = ts(60);
  const names = { U1: 'Maria', U2: 'Alfred - NPD', U3: 'Norma - QA', U5: 'Glenn - NPD', U6: 'Glenn - QA', U7: 'EJ - QA' };
  const replies = { [parent]: [
    { ts: ts(30), user: 'U1', text: 'Please assign a tester <@U3> <@U5> <@U6> <@U7>' },
    { ts: ts(29), user: 'U2', text: 'ready for testing in 1002' }] };
  const history = [{ ts: parent, text: post(16500), reply_count: 2, latest_reply: replies[parent][1].ts }];
  const fake = readyFake(posts, () => history, replies);
  g.setFetch((url, o) => {
    if (/users.info/.test(url)) { const id = new URL(url).searchParams.get('user'); return { body: { ok: true, user: { profile: { display_name: names[id] || id } } } }; }
    return fake(url, o);
  });
  g.ctx.syncSlack();
  const ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 1);
  const last = ready[0].split('\n').pop();
  assert.strictEqual(last, on.join(' + ') + ' shift: <@U3> <@U6> <@UAARON>');
  // IDs found are written to the QAs tab so they can be checked or corrected.
  const qa = plain(g.ss.getSheetByName('QAs').dump());
  assert.strictEqual(qa[1][3], 'U3'); assert.strictEqual(qa[2][3], 'U6'); assert.strictEqual(qa[3][3], '');
  g.props.READY_MENTION = 'off';
  assert.ok(!/shift:/.test(g.ctx.readyMessage_({ AxoNumber: '1', Readiness: 'initial', ReadySystem: '1001' }, '', [])));
});

t('shift hours: Day 5-14, Mid 13-22, Night 22-7 Manila, overlaps list both', () => {
  const g = loadGas();
  const at = (h, m = 0) => Array.from(g.ctx.shiftsOnNow_(new Date(Date.UTC(2026, 11, 9, (h - 8 + 24) % 24, m))));
  assert.deepStrictEqual(at(4), ['Night']);
  assert.deepStrictEqual(at(5), ['Day', 'Night']);
  assert.deepStrictEqual(at(6, 59), ['Day', 'Night']);
  assert.deepStrictEqual(at(7), ['Day']);
  assert.deepStrictEqual(at(13, 30), ['Day', 'Mid']);
  assert.deepStrictEqual(at(14), ['Mid']);
  assert.deepStrictEqual(at(21, 59), ['Mid']);
  assert.deepStrictEqual(at(22), ['Night']);
});

/* Threads in #endorsement-npd-qa (bot token) */
function threadFake(posts, history, replies, qaHistory = []) {
  const base = readyFake([], history, replies);
  let n = 0;
  return (url, o) => {
    if (/chat.postMessage/.test(url)) {
      const p = JSON.parse(o.payload);
      p.auth = o.headers.Authorization;
      p.ts = '1765000000.' + String(++n).padStart(6, '0');
      posts.push(p);
      return { body: { ok: true, ts: p.ts } };
    }
    if (/hooks.slack.com/.test(url)) throw new Error('webhook must not be used when threads are on');
    const u = new URL(url);
    if (/conversations.history/.test(url) && u.searchParams.get('channel') === 'CQA') return { body: { ok: true, messages: qaHistory } };
    return base(url, o);
  };
}
const threadProps = (extra = {}) => Object.assign({ SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', SLACK_BOT_TOKEN: 'xoxb-1', SLACK_NOTIFY_CHANNEL: 'CQA', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' }, extra);

t('threads: new AXO post is the parent; ready alert, QA update and assignment reply under it', () => {
  const g = loadGas({ props: threadProps() });
  g.ctx.setupSheets();
  g.ss.getSheetByName('QAs').getRange(2, 1, 2, 4).setValues([['Norma', 'TRUE', 'Day', 'UNORMA'], ['Glenn', 'TRUE', 'Night', '']]);
  const posts = [], parent = ts(5);
  const replies = { [parent]: [{ ts: ts(2), user: 'U2', text: 'ready for testing in 1003' }] };
  const history = [{ ts: parent, text: post(16600), reply_count: 1, latest_reply: replies[parent][0].ts }];
  g.setFetch(threadFake(posts, () => history, replies));
  g.ctx.syncSlack();
  assert.strictEqual(posts.length, 2, JSON.stringify(posts));
  assert.ok(/New AXO 16600/.test(posts[0].text) && !posts[0].thread_ts && posts[0].auth === 'Bearer xoxb-1' && posts[0].channel === 'CQA');
  assert.ok(/is ready for Initial testing/.test(posts[1].text) && posts[1].thread_ts === posts[0].ts);
  let a = plain(g.ctx.apiBootstrap()).axos.find((x) => x.axoNumber === '16600');
  assert.strictEqual(a.qaThreadTs, posts[0].ts);

  g.ctx.apiAddUpdate({ axoNumber: '16600', qa: 'Glenn', shiftDate: '2026-12-09', shift: 'Night', status: 'Failed - Initial', notes: 'Save button 500s\nsee video', files: [{ name: 'Video', url: 'https://drive.google.com/v' }] });
  const up = posts[2];
  assert.strictEqual(up.thread_ts, posts[0].ts);
  assert.ok(/:x: \*AXO 16600 · Failed - Initial\* · Glenn · Dec 9 Night shift/.test(up.text) && /> Save button 500s\n> see video/.test(up.text) && /<https:\/\/drive.google.com\/v\|Video>/.test(up.text), up.text);

  const d = plain(g.ctx.apiAssignAxo('16600', 'Glenn', ['Norma'], 'Please retest on Day shift'));
  const as = posts[3];
  assert.strictEqual(as.thread_ts, posts[0].ts);
  assert.ok(/AXO 16600\* assigned to <@UNORMA> by Glenn/.test(as.text) && /> Please retest/.test(as.text), as.text);
  assert.deepStrictEqual(d.axos.find((x) => x.axoNumber === '16600').assignedQas, ['Norma']);
  assert.strictEqual(d.assignments.length, 1);
  assert.deepStrictEqual(d.assignments[0].assignedTo, ['Norma']);
  assert.strictEqual(d.assignments[0].by, 'Glenn');

  // Hand-over: replaces Norma with Glenn; only the new person is mentioned.
  g.ctx.apiAssignAxo('16600', 'Norma', ['Glenn'], '');
  assert.ok(/handed over to Glenn by Norma \(was Norma\)/.test(posts[4].text), posts[4].text);
  // Sync later must not wipe the assignment or thread.
  g.props.SLACK_LAST_SYNC = ''; history[0].text = post(16600, '\n*Additional Info*\nmore');
  g.ctx.syncSlack();
  a = plain(g.ctx.apiBootstrap()).axos.find((x) => x.axoNumber === '16600');
  assert.deepStrictEqual(a.assignedQas, ['Glenn']); assert.strictEqual(a.qaThreadTs, posts[0].ts);
  // Clearing.
  g.ctx.apiAssignAxo('16600', 'Glenn', [], '');
  assert.ok(/no longer assigned/.test(posts[posts.length - 1].text));
  assert.deepStrictEqual(plain(g.ctx.apiBootstrap()).axos.find((x) => x.axoNumber === '16600').assignedQas, []);
});

t('threads: an AXO posted earlier by the webhook replies under that post, else gets a new parent', () => {
  const g = loadGas({ props: threadProps() });
  addAxo(g, post(16700)); addAxo(g, post(16701));
  const posts = [];
  g.setFetch(threadFake(posts, () => [], {}, [
    { ts: '1764000000.000100', bot_id: 'B1', text: ':new: *New AXO 16700* · HIGH\nThing' },
    { ts: '1764000000.000200', user: 'U9', text: ':new: *New AXO 16701* typed by a person' }]));
  g.ctx.apiAddUpdate({ axoNumber: '16700', qa: 'Norma', shiftDate: '2026-12-09', shift: 'Day', status: 'In Progress', notes: '' });
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].thread_ts, '1764000000.000100');
  g.ctx.apiAddUpdate({ axoNumber: '16701', qa: 'Norma', shiftDate: '2026-12-09', shift: 'Day', status: 'In Progress', notes: '' });
  assert.strictEqual(posts.length, 3);
  assert.ok(/New AXO 16701/.test(posts[1].text) && !posts[1].thread_ts);
  assert.strictEqual(posts[2].thread_ts, posts[1].ts);
  g.ctx.apiAddUpdate({ axoNumber: '16701', qa: 'Norma', shiftDate: '2026-12-09', shift: 'Day', status: 'Passed - Initial', notes: '' });
  assert.strictEqual(posts.length, 4); assert.strictEqual(posts[3].thread_ts, posts[1].ts);
});

t('threads: a thread ts that Sheets turned into a number is looked up again, so the update still goes in the thread', () => {
  const g = loadGas({ props: threadProps() });
  addAxo(g, post(16710));
  const sh = g.ss.getSheetByName('AXOs');
  const row = g.ctx.readRows_('AXOs', g.ctx.AXO_HEADERS).find((r) => r.AxoNumber === '16710');
  // What the live sheet holds: 1764000000.000123 stored as a number, cut to 15 digits.
  sh.getRange(row._row, g.ctx.AXO_HEADERS.indexOf('QaThreadTs') + 1).setValue(1764000000.00012);
  const posts = [];
  g.setFetch(threadFake(posts, () => [], {}, [{ ts: '1764000000.000123', bot_id: 'B1', text: ':new: *New AXO 16710* · HIGH\nThing' }]));
  g.ctx.apiAddUpdate({ axoNumber: '16710', qa: 'Glenn', shiftDate: '2026-12-11', shift: 'Night', status: 'Blocked', notes: 'Unable to ship using Fedex.' });
  assert.strictEqual(posts.length, 1, JSON.stringify(posts));
  assert.strictEqual(posts[0].thread_ts, '1764000000.000123');
  assert.ok(/^:warning: \*AXO 16710 · Blocked\* · Glenn · Dec 11 Night shift/.test(posts[0].text), posts[0].text);
  const a = plain(g.ctx.apiBootstrap()).axos.find((x) => x.axoNumber === '16710');
  assert.strictEqual(a.qaThreadTs, '1764000000.000123');
});

t('threads: QA updates are not posted with only a webhook or with THREAD_QA_UPDATES=off; Slack errors never fail a save', () => {
  const hook = loadGas({ props: { SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X' } });
  let calls = 0; hook.setFetch(() => { calls++; return { code: 200, body: 'ok' }; });
  addAxo(hook, post(16800));
  hook.ctx.apiAddUpdate({ axoNumber: '16800', qa: 'Norma', shiftDate: '2026-12-09', shift: 'Day', status: 'In Progress', notes: '' });
  assert.strictEqual(calls, 0);
  const off = loadGas({ props: threadProps({ THREAD_QA_UPDATES: 'off' }) });
  const posts = []; off.setFetch(threadFake(posts, () => [], {}));
  addAxo(off, post(16801));
  off.ctx.apiAddUpdate({ axoNumber: '16801', qa: 'Norma', shiftDate: '2026-12-09', shift: 'Day', status: 'In Progress', notes: '' });
  assert.strictEqual(posts.length, 0);
  const bad = loadGas({ props: threadProps() });
  bad.setFetch((url) => /chat.postMessage/.test(url) ? { body: { ok: false, error: 'not_in_channel' } } : { body: { ok: true, messages: [] } });
  addAxo(bad, post(16802));
  const d = plain(bad.ctx.apiAddUpdate({ axoNumber: '16802', qa: 'Norma', shiftDate: '2026-12-09', shift: 'Day', status: 'In Progress', notes: '' }));
  assert.strictEqual(d.updates.length, 1);
  assert.ok(/invite @NPD QA Tracker/.test(d.slackWarning));
});

t('assign: only QAs-tab names, needs who is assigning', () => {
  const g = loadGas();
  g.ctx.setupSheets();
  g.ss.getSheetByName('QAs').getRange(2, 1, 2, 2).setValues([['Norma', 'TRUE'], ['Old', 'FALSE']]);
  addAxo(g, post(16900));
  assert.throws(() => g.ctx.apiAssignAxo('16900', '', ['Norma']), /Pick your name/);
  assert.throws(() => g.ctx.apiAssignAxo('16900', 'Norma', ['Old']), /not on the QAs tab/);
  assert.throws(() => g.ctx.apiAssignAxo('99999', 'Norma', ['Norma']), /not in the tracker/);
  const d = plain(g.ctx.apiAssignAxo('16900', 'Norma', ['Norma', 'Norma']));
  assert.deepStrictEqual(d.axos[0].assignedQas, ['Norma']);
});

t('Not Tested is no longer a status; removeNotTestedUpdates moves old ones aside', () => {
  const g = loadGas();
  addAxo(g, 'Axo Number: 17000 - Bug AXO: x');
  assert.ok(g.ctx.STATUSES.indexOf('Not Tested') < 0);
  assert.throws(() => g.ctx.apiAddUpdate({ axoNumber: '17000', qa: 'EJ', shiftDate: '2026-12-10', shift: 'Day', status: 'Not Tested' }), /status/);
  g.ctx.apiAddUpdate({ axoNumber: '17000', qa: 'EJ', shiftDate: '2026-12-10', shift: 'Day', status: 'In Progress' });
  const up = g.ss.getSheetByName('Updates');
  up.getRange(3, 1, 2, 10).setValues([
    ['legacy-a-notTested-0', '17000', 'EJ', '2026-12-01', 'Day', 'Not Tested', '', '[]', '2026-12-01T00:00:00Z', ''],
    ['legacy-b-notTested-0', '17000', 'Glenn', '2026-12-02', 'Night', 'Not Tested', '', '[]', '2026-12-02T00:00:00Z', '']]);
  assert.strictEqual(g.ctx.removeNotTestedUpdates(), 2);
  const left = plain(g.ctx.apiBootstrap()).updates;
  assert.deepStrictEqual(left.map(u => u.status), ['In Progress']);
  assert.strictEqual(g.ss.getSheetByName('RemovedUpdates').getLastRow(), 3);
  assert.strictEqual(g.ctx.removeNotTestedUpdates(), 0);
});

t('old tracker sync: skips Not Tested, brings edits over, re-runs safely', () => {
  const OLD = '1WSI1MeqS421MSfTvh2HewJtBi9HVMKcib4EHJOCu8s0';
  const row = (id, sections, at) => [id, '2026-12-09', 'Day', 'Norma', JSON.stringify({ sections }), at, at];
  const sheet = [['Id', 'ShiftDate', 'Shift', 'QAResource', 'Payload', 'CreatedAt', 'UpdatedAt'],
    row('e1', { workedOn: [{ axo: '17100', status: 'In Progress', note: 'a' }], notTested: [{ axo: '17101' }] }, '2026-12-09T02:00:00.000Z')];
  const g = loadGas({ external: { [OLD]: { Endorsements: sheet } } });
  ['17100', '17101'].forEach(nm => addAxo(g, 'Axo Number: ' + nm + ' - T'));
  let r = plain(g.ctx.syncOldTracker());
  assert.strictEqual(r.updatesAdded, 1);
  sheet[1] = row('e1', { workedOn: [{ axo: '17100', status: 'Passed - Develop/Deployment', note: 'done' }] }, '2026-12-09T02:00:00.000Z');
  r = plain(g.ctx.syncOldTracker());
  assert.strictEqual(r.updatesAdded, 0);
  assert.strictEqual(r.updatesEdited, 1);
  assert.strictEqual(r.closed, 1);
  const b = plain(g.ctx.apiBootstrap());
  assert.strictEqual(b.updates.length, 1);
  assert.strictEqual(b.updates[0].status, 'Passed - Develop/Deployment');
  assert.strictEqual(b.updates[0].notes, 'done');
  assert.strictEqual(plain(g.ctx.syncOldTracker()).updatesEdited, 0);
  g.props.OLD_TRACKER_SYNC = 'off';
  assert.strictEqual(g.ctx.syncOldTracker(), null);
});

t('Slack QA replies in #axo-assignments threads become updates, once', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', READY_INIT: 'yes' } });
  g.ctx.setupSheets();
  g.ss.getSheetByName('QAs').getRange(2, 1, 2, 4).setValues([['Norma', 'TRUE', 'Mid', ''], ['Glenn', 'TRUE', 'Night', '']]);
  const parent = '1796665331.562819';
  const names = { U1: 'Maria', U3: 'Norma - QA', U6: 'Glenn - QA', U9: 'Alfred - NPD' };
  const replies = { [parent]: [
    { ts: '1796709600.000100', user: 'U3', text: 'boss anong creds sa 1006?' },
    { ts: '1796713200.000100', user: 'U3', text: 'Initial testing passed <https://x.sharepoint.com/a|INITIAL_AXO 17200>' },
    { ts: '1796713300.000100', user: 'U9', text: 'Initial testing passed' },
    { ts: '1796743800.000100', user: 'U6', text: 'develop testing - passed - test file <https://x.sharepoint.com/b>' }] };
  const history = [{ ts: parent, text: post(17200), reply_count: 4, latest_reply: '1796743800.000100' }];
  g.setFetch((url) => {
    const u = new URL(url), m = u.pathname.split('/').pop();
    if (m === 'users.info') { const id = u.searchParams.get('user'); return { body: { ok: true, user: { profile: { display_name: names[id] || id } } } }; }
    if (m === 'conversations.history') return { body: { ok: true, messages: history } };
    if (m === 'conversations.replies') return { body: { ok: true, messages: [{ ts: parent }].concat(replies[parent]) } };
    if (m === 'auth.test') return { body: { ok: true, url: 'https://erp.slack.com/' } };
    return { body: { ok: true } };
  });
  g.ctx.syncSlack();
  let b = plain(g.ctx.apiBootstrap());
  const ups = b.updates.filter(u => u.axoNumber === '17200').sort((x, y) => x.createdAt.localeCompare(y.createdAt));
  assert.deepStrictEqual(ups.map(u => [u.qa, u.status, u.shift]), [['Norma', 'Passed - Initial', 'Mid'], ['Glenn', 'Passed - Develop/Deployment', 'Night']]);
  assert.strictEqual(ups[0].id, 'slack-1796713200.000100');
  assert.deepStrictEqual(ups.map(u => u.shiftDate), ['2026-12-08', '2026-12-08']);
  assert.strictEqual(ups[0].files[0].url, 'https://x.sharepoint.com/a');
  assert.ok(/from Slack/.test(ups[0].notes));
  assert.strictEqual(b.axos.filter(a => a.axoNumber === '17200')[0].state, 'Closed');
  // A catch-up re-read adds nothing new.
  const c = plain(g.ctx.catchUpSlackQaUpdates(30));
  assert.strictEqual(c.added.length, 0);
  assert.strictEqual(plain(g.ctx.apiBootstrap()).updates.length, 2);
});

t('tidySlackQaUpdates re-reads statuses and drops Slack copies the QA also logged', () => {
  const g = loadGas();
  g.ctx.setupSheets();
  addAxo(g, 'Axo Number: 17400 - T');
  addAxo(g, 'Axo Number: 17401 - T');
  const up = g.ss.getSheetByName('Updates');
  up.getRange(2, 1, 3, 10).setValues([
    ['slack-1.1', '17400', 'Mathew', '2026-12-01', 'Night', 'Failed - Initial', 'deployment testing + regression testing passed (failed scenarios later) (from Slack)', '[]', '2026-12-01T15:00:00Z', ''],
    ['slack-1.2', '17401', 'EJ', '2026-12-02', 'Day', 'Passed - Initial', 'Initial testing passed (from Slack)', '[]', '2026-12-02T02:00:00Z', ''],
    ['legacy-x-workedOn-0', '17401', 'EJ', '2026-12-02', 'Day', 'Passed - Initial', '', '[]', '2026-12-02T06:00:00Z', '']]);
  const r = plain(g.ctx.tidySlackQaUpdates());
  assert.deepStrictEqual(r, { fixed: 1, removed: 1, closed: ['17400'] });
  const b = plain(g.ctx.apiBootstrap());
  assert.deepStrictEqual(b.updates.map(u => u.id).sort(), ['legacy-x-workedOn-0', 'slack-1.1']);
  assert.strictEqual(b.updates.filter(u => u.id === 'slack-1.1')[0].status, 'Passed - Develop/Deployment');
  assert.deepStrictEqual(plain(g.ctx.tidySlackQaUpdates()), { fixed: 0, removed: 0, closed: [] });
});

t('Slack QA reply is skipped when the QA logged the same status in the tracker that shift', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1' } });
  g.ctx.setupSheets();
  addAxo(g, 'Axo Number: 17300 - T');
  g.ss.getSheetByName('QAs').getRange(2, 1, 1, 4).setValues([['Norma', 'TRUE', 'Mid', '']]);
  // 1796629260 = 2026-12-07 15:41 Manila, Mid shift
  g.ctx.apiAddUpdate({ axoNumber: '17300', qa: 'Norma', shiftDate: '2026-12-07', shift: 'Mid', status: 'Passed - Initial' });
  const added = plain(g.ctx.applySlackQaUpdates_([{ axoNumber: '17300', ts: '1796629260.000100', who: 'Norma - QA', text: 'Initial testing passed' }]));
  assert.deepStrictEqual(added, []);
  g.props.SLACK_QA_UPDATES = 'off';
});

t('redeploy: a later ready signal clears the assigned QA and posts again; the first signal does not', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  g.ctx.setupSheets();
  g.ss.getSheetByName('QAs').getRange(2, 1, 1, 4).setValues([['Glenn', 'TRUE', 'Night', '']]);
  const posts = [], parent = ts(300);
  const replies = { [parent]: [] };
  const history = [{ ts: parent, text: post(16700), reply_count: 0 }];
  g.setFetch(readyFake(posts, () => history, replies));
  g.ctx.syncSlack();
  g.ctx.apiAssignAxo('16700', 'Tessa', ['Glenn']); // assigned before any ready signal
  g.ss.getSheetByName('Assignments').getRange(2, 6).setValue(new Date(Date.now() - 200 * 60000).toISOString());
  replies[parent].push({ ts: ts(120), user: 'U2', text: 'ready for testing in 1001' });
  history[0].reply_count = 1; history[0].latest_reply = replies[parent][0].ts;
  g.ctx.syncSlack();
  let a = plain(g.ctx.apiBootstrap()).axos.find((x) => x.axoNumber === '16700');
  assert.deepStrictEqual(a.assignedQas, ['Glenn'], 'first ready signal keeps the QA');
  // Same system again 100 minutes later (a redeploy), after a fresh assignment.
  replies[parent].push({ ts: ts(20), user: 'U2', text: 'redeployed, ready for testing in 1001' });
  history[0].reply_count = 2; history[0].latest_reply = replies[parent][1].ts;
  g.ctx.syncSlack();
  const b = plain(g.ctx.apiBootstrap());
  a = b.axos.find((x) => x.axoNumber === '16700');
  assert.deepStrictEqual(a.assignedQas, [], 'redeploy clears the QA');
  const hist = b.assignments.filter((x) => x.axoNumber === '16700');
  assert.ok(hist.some((x) => x.by === 'Tracker' && /cleared Glenn/.test(x.note)));
  const ready = posts.filter((p) => /is ready for/.test(p));
  assert.ok(/Redeployed: Glenn unassigned/.test(ready[ready.length - 1]), ready.join('\n---\n'));
});

t('#php-client-deployment-updates: the bot\'s "Merged" reply on a develop merge is ready in 8080 (AXO 15792)', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', PHP_DEPLOY_CHANNEL_ID: 'G7', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  const posts = [], dev = ts(90);
  const cloud = {
    php: [{ ts: dev, bot_id: 'B1', text: '<@U1> requested approval from <@U1> for merging into develop\n• AXO 15792 [2774] - [Frontend] - Carrier Development UPS Trade Direct logic updates\n• <https://git.erp-is.com/x/-/merge_requests/563>\nApprover: <@U1>\nDeployment options: ', reply_count: 1, latest_reply: ts(10) }],
    replies: { [dev]: [{ ts: ts(10), bot_id: 'B1', text: 'Merged, <@U1>' }] }
  };
  g.setFetch(readyFake(posts, () => [{ ts: ts(300), text: post(15792) }], {}, cloud));
  g.ctx.syncSlack();
  const ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 1, ready.join('\n'));
  assert.ok(/AXO 15792 is ready for Develop testing in 8080/.test(ready[0]), ready[0]);
});

t('test deploy channel (TEST_DEPLOY_CHANNEL_ID) is read like #npd-cloud-testing', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', TEST_DEPLOY_CHANNEL_ID: 'C9', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  const posts = [], req = ts(200);
  const cloud = { history: [{ ts: req, user: 'U1', text: 'pls deploy to 1003 ```AXO 15764 test```', reply_count: 1, latest_reply: ts(10) }],
    replies: { [req]: [{ ts: ts(10), user: 'U4', text: 'this is deployed' }] } };
  g.setFetch(readyFake(posts, () => [{ ts: ts(300), text: post(15764) }], {}, cloud));
  g.ctx.syncSlack();
  const ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 1);
  assert.ok(/Initial testing in 1003/.test(ready[0]) && /in #fake_deployment_requests/.test(ready[0]), ready[0]);
  assert.ok(g.props.CLOUD_SEEN_TEST && !g.props.CLOUD_SEEN);
});

t('#php-client-deployment-updates: a deployed reply on a develop merge request makes it ready in 8080', () => {
  const g = loadGas({ props: { SLACK_USER_TOKEN: 'x', SLACK_CHANNEL_ID: 'G1', PHP_DEPLOY_CHANNEL_ID: 'G7', SLACK_NOTIFY_WEBHOOK: 'https://hooks.slack.com/services/T/B/X', READY_INIT: 'yes' } });
  const posts = [], dev = ts(90), qual = ts(80);
  const cloud = {
    php: [
      { ts: dev, bot_id: 'B1', text: '<@U1> requested approval from <@U1> for merging into develop\n• Axo 15786 Bug AXO: Net Value not populating\n• https://git.erp-is.com/x/-/merge_requests/557', reply_count: 1, latest_reply: ts(85) },
      { ts: qual, bot_id: 'B1', text: '<@U1> requested approval from <@U1> for merging into quality\n• Axo 15790 Quality Update', reply_count: 1, latest_reply: ts(5) }
    ],
    replies: {
      [dev]: [{ ts: ts(85), bot_id: 'B1', text: 'Requesting approval from <@U1>' }],
      [qual]: [{ ts: ts(5), bot_id: 'B1', text: 'Deployed to server, please test your changes <@U1>' }]
    }
  };
  g.setFetch(readyFake(posts, () => [{ ts: ts(300), text: post(15786) }, { ts: ts(299), text: post(15790) }], {}, cloud));
  g.ctx.syncSlack();
  assert.ok(!posts.some((p) => /is ready for/.test(p))); // not merged yet; quality merge ignored
  cloud.replies[dev].push({ ts: ts(10), bot_id: 'B1', username: 'Deployment Merge Request', text: 'Deployed to server, please test your changes <@U1>' },
    { ts: ts(9), user: 'U4', text: '<@U3> for testing' });
  cloud.php[0].reply_count = 3; cloud.php[0].latest_reply = ts(9);
  g.ctx.syncSlack();
  const ready = posts.filter((p) => /is ready for/.test(p));
  assert.strictEqual(ready.length, 1, ready.join('\n'));
  assert.ok(/AXO 15786 is ready for Develop testing in 8080/.test(ready[0]) && /#php-client-deployment-updates/.test(ready[0]) && /archives\/G7\/p/.test(ready[0]), ready[0]);
  assert.ok(g.props.PHP_DEPLOY_SEEN);
});

console.log(n + ' tests passed');
