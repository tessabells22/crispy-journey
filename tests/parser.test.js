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
  assert.strictEqual(u.length, 2);
  assert.strictEqual(u[0].id, 'legacy-e9-workedOn-0');
  assert.strictEqual(u[0].axoNumber, '15242');
  assert.strictEqual(u[0].status, 'Failed - Initial');
  assert.strictEqual(u[1].status, 'Not Tested');
  assert.strictEqual(u[1].updatedAt, '2026-10-08T05:00:00Z');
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
  assert.deepStrictEqual(r('Ok to move to Develop'), { stage: 'develop', system: '8080' });
  assert.deepStrictEqual(r('good to go, you can move this to develop'), { stage: 'develop', system: '8080' });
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
  assert.ok(P.isDeployedReply('this is deployed boss <@U1|Riza - RnD>'));
  assert.ok(P.isDeployedReply('fyi <@U2|Christopher - QA> <@U3|Norma - QA>'));
  assert.ok(!P.isDeployedReply('will deploy later'));
  assert.ok(!P.isDeployedReply('is this deployed?'));
  assert.strictEqual(P.readinessLabel('initial', '1006'), 'Ready: Initial · 1006');
  assert.strictEqual(P.readinessLabel('', ''), 'Waiting on dev');
});

console.log(n + ' tests passed');
