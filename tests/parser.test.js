/* Run: node tests/parser.test.js  (no dependencies) */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'Parser.gs'), 'utf8'), ctx);
const P = ctx.module.exports;

let n = 0;
function t(name, fn) { fn(); n++; console.log('ok -', name); }

// 1. Slack API text, bold labels on their own lines (typical workflow output)
const apiText = [
  '*Axo Number*',
  '15611 - [Frontend] - Bug AXO: OTM: Importer Details Change after Ship Confirmation',
  '*Priority*',
  'High',
  '*Link*',
  '<https://shiperp.axosoft.com/viewitem?id=15611&amp;type=defects|https://shiperp.axosoft.com/viewitem?id=15611&amp;type=defects>',
  '*Additional Info*',
  'Repro in QA2 only.',
  'Check importer address too.',
  '*Raised By*',
  '<@U012ABC|Maria>',
  '*Due Date*',
  'Nov 20, 2026',
  '*Client*',
  'Acme Corp',
  '*Ticket Number*',
  'CS-4821'
].join('\n');

t('parses labelled multi-line workflow post', () => {
  const a = P.parseAxoPost(apiText);
  assert.strictEqual(a.axoNumber, '15611');
  assert.strictEqual(a.title, '[Frontend] - Bug AXO: OTM: Importer Details Change after Ship Confirmation');
  assert.strictEqual(a.priority, 'High');
  assert.strictEqual(a.link, 'https://shiperp.axosoft.com/viewitem?id=15611&type=defects');
  assert.strictEqual(a.additionalInfo, 'Repro in QA2 only.\nCheck importer address too.');
  assert.strictEqual(a.raisedBy, 'Maria');
  assert.strictEqual(a.dueDate, '2026-11-20');
  assert.strictEqual(a.client, 'Acme Corp');
  assert.strictEqual(a.ticketNumber, 'CS-4821');
});

// 2. Text copied from the Slack desktop client (inline "Label: value")
const pasted = `NPD Axo Assignment  Workflow  10:32 AM
Axo Number: 15702 - [Backend] - Feature AXO: Carrier rate refresh
Priority: Urgent
Link: https://shiperp.axosoft.com/viewitem?id=15702
Additional Info: N/A
Raised By: @John Cruz
Due Date: 11/18/2026
Client: Globex
Ticket Number: 99812
3 replies
@Dev Person assigned to Axo 15702 - [Backend] - Feature AXO: Carrier rate refresh`;

t('parses pasted inline post with assignee reply', () => {
  const a = P.parseAxoPost(pasted);
  assert.strictEqual(a.axoNumber, '15702');
  assert.strictEqual(a.title, '[Backend] - Feature AXO: Carrier rate refresh');
  assert.strictEqual(a.priority, 'Urgent');
  assert.strictEqual(a.raisedBy, 'John Cruz');
  assert.strictEqual(a.dueDate, '2026-11-18');
  assert.strictEqual(a.ticketNumber, '99812');
  assert.deepStrictEqual([...a.devAssignees], ['Dev Person']);
});

t('returns null when there is no AXO number', () => {
  assert.strictEqual(P.parseAxoPost('hello team, standup in 5'), null);
});

t('parseAssignments handles mentions and variants', () => {
  const r = P.parseAssignments('<@U9|ana.r> assigned to Axo 15611 - x\n@Ben has been assigned to AXO #15612', {});
  assert.deepStrictEqual([...r.map(x => x.assignee + ':' + x.axoNumber)], ['ana.r:15611', 'Ben:15612']);
  const r2 = P.parseAssignments('<@U77> assigned to Axo 15611', { U77: 'Carla' });
  assert.strictEqual(r2[0].assignee, 'Carla');
});

t('blocksToText flattens rich_text blocks', () => {
  const blocks = [{ type: 'rich_text', elements: [
    { type: 'rich_text_section', elements: [{ type: 'text', text: 'Axo Number: ', style: { bold: true } }, { type: 'text', text: '15800 - Bug AXO: X' }] },
    { type: 'rich_text_section', elements: [{ type: 'text', text: 'Link: ' }, { type: 'link', url: 'https://a.axosoft.com/1' }] }
  ]}];
  const a = P.parseAxoPost(P.blocksToText(blocks));
  assert.strictEqual(a.axoNumber, '15800');
  assert.strictEqual(a.link, 'https://a.axosoft.com/1');
});

t('normalizeDueDate formats', () => {
  assert.strictEqual(P.normalizeDueDate('2026-1-5'), '2026-01-05');
  assert.strictEqual(P.normalizeDueDate('5 December 2026'), '2026-12-05');
  assert.strictEqual(P.normalizeDueDate('September 3rd, 2026'), '2026-09-03');
  assert.strictEqual(P.normalizeDueDate('ASAP'), '');
});

t('mergeAxo keeps existing values over blanks and unions assignees', () => {
  const m = P.mergeAxo({ axoNumber: '1', priority: 'High', devAssignees: ['A'] }, { axoNumber: '1', priority: '', client: 'C', devAssignees: ['a', 'B'] });
  assert.strictEqual(m.priority, 'High');
  assert.strictEqual(m.client, 'C');
  assert.deepStrictEqual([...m.devAssignees], ['A', 'B']);
});

t('workflow footer is not read as a field value', () => {
  const a = P.parseAxoPost('*Axo Number:*\n15612 - [Frontend] - Bug AXO: X\n*Client:*\nEntrust\n*Ticket Number:*\n\nPlease assign a resource <!here>');
  assert.strictEqual(a.client, 'Entrust');
  assert.strictEqual(a.ticketNumber, '');
});

t('legacyUpdatesFrom maps endorsement rows to updates', () => {
  const rows = [['e9', '2026-10-08', 'Mid', 'EJ', JSON.stringify({ sections: { workedOn: [{ axo: '#15242', status: 'Failed', note: 'n' }, { axo: 'NAZDAR', status: 'Blocked' }], notTested: [{ axo: '15263' }] } }), '2026-10-08T05:00:00Z', '']];
  const u = P.legacyUpdatesFrom(rows).map(x => ({ ...x }));
  assert.strictEqual(u.length, 1, 'Not Tested section is skipped');
  assert.strictEqual(u[0].id, 'legacy-e9-workedOn-0');
  assert.strictEqual(u[0].axoNumber, '15242');
  assert.strictEqual(u[0].status, 'Failed - Initial');
  assert.strictEqual(u[0].updatedAt, '2026-10-08T05:00:00Z');
  const u2 = P.legacyUpdatesFrom([['e10', '2026-10-09', 'Day', 'EJ', JSON.stringify({ sections: { workedOn: [{ axo: '15300' }, { axo: '15301', status: 'Not Tested' }] } }), '', '']]);
  assert.strictEqual(u2.length, 1);
  assert.strictEqual(u2[0].status, 'In Progress');
});

t('parseQaSlackUpdate reads QA status replies and skips chatter', () => {
  const st = x => { const r = P.parseQaSlackUpdate(x); return r ? r.status : null; };
  const cases = [
    ['Initial testing passed <@U9JLXDKQA> <https://x.sharepoint.com/a|INITIAL_AXO 15790>', 'Passed - Initial'],
    ['Deployment testing passed <https://x.sharepoint.com/a|QUALITY_AXO 15777 [2774]>', 'Passed - Develop/Deployment'],
    ['15790 - deployment testing passed, test file sent', 'Passed - Develop/Deployment'],
    ['initial test file sent, passed. fyr: <https://x/a|INITIAL_Axo 1>', 'Passed - Initial'],
    ['deployment test file sent, passed. fyr: <https://x/a|QUALITY_Ax>', 'Passed - Develop/Deployment'],
    ['Backend testing passed (with confirmation) <https://x/a|BACKEND>', 'Passed - Initial'],
    ['Quality testing passed <@U1> <https://x/a|Q>', 'Passed - Develop/Deployment'],
    ['develop testing - passed - test file <https://x/a>', 'Passed - Develop/Deployment'],
    ['Initial Testing done, passed → <https://x/a|15766 Test File>', 'Passed - Initial'],
    ['retest file sent, passed. fyr: <https://x/a|1209_INITIAL_AXO 15>', 'Passed - Initial'],
    ['Initial testing failed Boss <@U0BQ246KRSR> <https://x/a|T>', 'Failed - Initial'],
    ['Retest via UI failed <https://x/a|1204_BACKEND_AXO_15745 [2774]>', 'Failed - Initial'],
    ['Retest failed <https://x/a|1209_BACKEND_AXO_15745 [2774] - [Bac>', 'Failed - Initial'],
    ['Initial testing in progress.', 'In Progress'],
    ['develop testing in progress', 'In Progress'],
    ['Testing started….', 'In Progress'],
    ['Initial retest started', 'In Progress'],
    ['Test Update: Testing still in progress…', 'In Progress'],
    ['testing on hold will wait for db to be deployed to 1003', 'Blocked'],
    ['Checking boss', null],
    ['Test file updated boss <@U08N86ZPTB4>. Please see <https://x/a>', null],
    ['Please review the testing for *AXO 15791 [2774]* You may find the test file <https://x/a>', null],
    ['Endorsing to <@U016MEP7YGZ> <@U09LMN44XQ9>', null],
    ['boss anong creds sa 1006? ni-try ko yung creds for Weber di nag wowork e', null],
    ['hi boss pwede magpaconfigure po ng 8080 for testing nitong axo. thank u', null],
    ['Hi Abbi. updated na yung test file', null],
    ['requested scenario is added in Scenario 3 and passed. fyi boss', null],
    ['done retesting failed scenario, Passed → <https://x/a|15589 updated test file>', 'Passed - Initial'],
    ['15589 - deployment testing + regression testing passed (failed scenarios will be addressed in a new axo)', 'Passed - Develop/Deployment'],
    ['updated test file sent, passed. fyr: <https://x/a|QUALITY 2_AXO 15595 [2774]>', 'Passed - Develop/Deployment'],
    ['Boss <@U08N86X3HGS> regression testing failed, test file sent <https://x/a|1203_RETEST_Develop_AXO 15589>', 'Failed - Develop/Deployment'],
    ['retest file sent, passed. fyr: <https://x/a|1209_INITIAL_AXO 15777>', 'Passed - Initial']
  ];
  cases.forEach(([text, want]) => assert.strictEqual(st(text), want, text));
});

t('qaShiftFor puts early-morning Night replies on the previous day', () => {
  assert.deepStrictEqual({ ...P.qaShiftFor('2026-12-09T18:30:00Z', 'Night') }, { shiftDate: '2026-12-09', shift: 'Night' }); // 2:30 AM Manila 12-10
  assert.deepStrictEqual({ ...P.qaShiftFor('2026-12-10T02:00:00Z', 'Day') }, { shiftDate: '2026-12-10', shift: 'Day' });
  assert.deepStrictEqual({ ...P.qaShiftFor('2026-12-10T07:00:00Z', '') }, { shiftDate: '2026-12-10', shift: 'Mid' });
  assert.deepStrictEqual({ ...P.qaShiftFor('2026-12-10T15:00:00Z', '') }, { shiftDate: '2026-12-10', shift: 'Night' });
  // A Night QA replying at 11:20 AM (outside their shift) is put on the shift that was on.
  assert.deepStrictEqual({ ...P.qaShiftFor('2026-12-08T03:20:00Z', 'Night') }, { shiftDate: '2026-12-08', shift: 'Day' });
});

t('slackLinks pulls test-file links', () => {
  const f = JSON.parse(JSON.stringify(P.slackLinks('passed <https://x.sharepoint.com/a?e=1&amp;b=2|INITIAL_AXO 1> and <https://y/b>')));
  assert.deepStrictEqual(f, [{ name: 'INITIAL_AXO 1', url: 'https://x.sharepoint.com/a?e=1&b=2' }, { name: 'Test file', url: 'https://y/b' }]);
});

t('closesAxo: Backend closes at Passed - Initial, others at Develop/Deployment', () => {
  assert.strictEqual(P.closesAxo('[Backend] - PRLA_V2: New EOD Close API', 'Passed - Initial'), true);
  assert.strictEqual(P.closesAxo('[7139] [Back-end] - thing', 'Passed - Initial'), true);
  assert.strictEqual(P.closesAxo('[Frontend] - Bug AXO: x', 'Passed - Initial'), false);
  assert.strictEqual(P.closesAxo('[Frontend] - Bug AXO: x', 'Passed - Develop/Deployment'), true);
  assert.strictEqual(P.closesAxo('[Backend] x', 'In Progress'), false);
});

t('ready-for-QA replies: system number plus a ready word, negations and questions ignored', () => {
  const r = (x) => JSON.parse(JSON.stringify(P.parseReadySignal(x)));
  assert.deepStrictEqual(r('ready for testing in <http://1006|1006>.'), { stage: 'initial', system: '1006' });
  assert.deepStrictEqual(r('deployed to 1002'), { stage: 'initial', system: '1002' });
  // AXO 15792: the BA's go-ahead is not a deploy.
  assert.strictEqual(P.parseReadySignal('Okay to move to Develop'), null);
  assert.strictEqual(P.parseReadySignal('good to go, you can move this to develop'), null);
  assert.deepStrictEqual(r('8080 is updated'), { stage: 'develop', system: '8080' });
  for (const no of ['ok to move to develop?', 'not yet ready for testing in 1006', 'will be ready for testing in 1003 tomorrow',
    'hi boss requesting to update 8080', 'please deploy to 1001', 'ready for testing', 'testing in 1006 now', '<@U2> assigned to Axo 15764'])
    assert.strictEqual(P.parseReadySignal(no), null, no);
  assert.ok(P.isAssignTesterPing('Please assign a tester <@U1|Glenn - QA>'));
});

t('#npd-cloud-testing: AXO numbers, target system, deploy confirmation', () => {
  assert.deepStrictEqual(Array.from(P.axoNumbersIn('hi boss requesting to update 8080.\n```AXO 15764 [2774] - [Frontend] - Bug AXO- Hazmat```')), ['15764']);
  assert.deepStrictEqual(Array.from(P.axoNumbersIn('requesting to deploy `bugfix/axo-15766` to 1001')), ['15766']);
  assert.deepStrictEqual(Array.from(P.axoNumbersIn('deploy Coleto Dev DB to 1002')), []);
  assert.strictEqual(P.deployTargetSystem('requesting to deploy `bugfix/axo-15766` to 1001'), '1001');
  assert.strictEqual(P.deployTargetSystem('requesting to update 8080'), '8080');
  // AXO 15792: the confirming reply named 1003; its permalink's digits are not a system.
  assert.strictEqual(P.deployTargetSystem('Boss <@U1|Rein - NPD> fyi, Deployed `feature/axo-15792` to 1003 as well, <https://erp-is.slack.com/archives/C092DNB79A9/p1797011309591069>'), '1003');
  assert.strictEqual(P.deployTargetSystem('see <https://x.slack.com/archives/C1/p1797010080123456>'), '');
  assert.ok(P.isDeployedReply('this is deployed boss <@U1|Riza - RnD>'));
  assert.ok(P.isDeployedReply('fyi <@U2|Christopher - QA> <@U3|Norma - QA>'));
  assert.ok(!P.isDeployedReply('will deploy later'));
  assert.ok(!P.isDeployedReply('is this deployed?'));
  assert.strictEqual(P.readinessLabel('initial', '1006'), 'Ready: Initial · 1006');
  assert.strictEqual(P.readinessLabel('', ''), 'Waiting on dev');
});

t('php-client-deployment-updates: develop merge requests and their deployed replies', () => {
  const req = '<@U1|Jeff-NPD> requested approval from <@U1|Jeff-NPD> for merging into develop\n• Axo 15786 Bug AXO: Net Value not populating\n• https://git.erp-is.com/x/-/merge_requests/557';
  assert.strictEqual(P.mergeRequestTarget(req), '8080');
  assert.deepStrictEqual(Array.from(P.axoNumbersIn(req)), ['15786']);
  assert.deepStrictEqual(Array.from(P.axoNumbersIn('• Bugfix/axo 15766: Remove Commas')), ['15766']);
  assert.strictEqual(P.mergeRequestTarget('<@U1> requested approval from <@U1> for merging into quality\n• Quality Update'), '');
  assert.ok(P.isMergeDeployedReply('Merged, <@U1|Jeff-NPD>'));
  assert.ok(P.isMergeDeployedReply('Merged, <@U1|Jeff-NPD>\n<@U1|Jeff-NPD> clicked *Mark as deployed*'));
  assert.ok(!P.isMergeDeployedReply('15369 - deployment testing passed, test file sent'));
  assert.ok(P.isMergeDeployedReply('Deployed to server, please test your changes <@U1|Jeff-NPD>'));
  assert.ok(P.isMergeDeployedReply('<@U5|Ervin - QA> for testing'));
  assert.ok(!P.isMergeDeployedReply('not deployed yet'));
  assert.ok(!P.isMergeDeployedReply('is this deployed?'));
});

console.log(n + ' tests passed');
