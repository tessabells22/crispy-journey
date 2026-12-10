# NPD QA AXO Tracker

A Google Apps Script web app where NPD QAs log their updates on AXOs. QAs don't add AXOs:
new ones come in by themselves from the **#axo-assignments** Slack channel (posted by the
"NPD Axo Assignment" workflow).

This is a separate project from the NPD QA Endorsement Tracker. It has its own Sheet,
its own Apps Script project and its own deployment, and shares nothing with it. It uses the
ShipERP colours with its own layout: a shift header, queues, AXO cards and a side panel with
the update form and history.

## What QAs do

1. Pick their name at the top right (remembered per browser).
2. Open the AXO they worked on from a queue (**Ready to test**, **Assigned to a QA**, **Newly created**, **My AXOs**, **Due in 2 days**,
   **Blocked or failing**, ...), or use **Add update** at the top.
3. In the side panel, record status, shift date, shift (Day / Mid / Night), notes and test
   file links. The shift date and shift default to the current Manila shift.

Every update is kept, so an AXO shows its full history and everyone who worked on it.
Several QAs can update the same AXO. An update with **Passed - Develop/Deployment** closes
the AXO (an AXO titled **[Backend]** closes at **Passed - Initial**); **Reopen** in the AXO panel brings it back, and **Mark closed** closes one by hand.

Statuses: In Progress, Passed - Initial, Passed - Develop/Deployment,
Failed - Initial, Failed - Develop/Deployment, Needs Monitoring, Urgent/High Prio, Blocked.
("Not Tested" was removed on 2026-12-10; `removeNotTestedUpdates()` moved the old ones to a RemovedUpdates tab.)

Updates also arrive on their own from two places:

- **Old Endorsement Tracker** (read only): `syncOldTracker()` runs every 15 minutes
  (install once with `setupOldTrackerSync()`), adding new AXO lines and bringing over
  lines edited there. Its "Not Tested" section is skipped. `OLD_TRACKER_SYNC=off` stops it.
- **Slack**: QA replies in an AXO's #axo-assignments thread such as "Initial testing passed
  <test file>", "Deployment testing passed", "Retest failed", "testing in progress" or
  "on hold" become updates (QA from the "Name - QA" Slack name, test-file links kept, a link
  to the reply). Chatter and questions are skipped, and a status the QA already logged for
  that AXO and shift date is not added twice. A pass can close an AXO; a Slack reply never
  reopens one. `catchUpSlackQaUpdates()` reads the last 30 days of threads;
  `SLACK_QA_UPDATES=off` stops it. A Slack update is dropped when the QA also logged that AXO for
  that shift date in the tracker or old tracker; `tidySlackQaUpdates()` re-checks them (runs after each old-tracker sync).

## Files

| File | What it is |
|---|---|
| `Code.gs` | Server: Sheet storage, Slack sync, web app API |
| `Parser.gs` | The AXO parser used by the Slack sync |
| `Index.html`, `Styles.html`, `Script.html` | The web app page |
| `appsscript.json` | Manifest (time zone, scopes, web app access) |
| `tests/`, `tools/` | Local tests and preview. Not uploaded to Apps Script |

## Setup

### 1. Sheet and script

1. Create a **new** Google Sheet, e.g. "NPD QA AXO Tracker".
2. **Extensions > Apps Script**.
3. Replace `Code.gs` with this repo's `Code.gs`. Add a script file **`Parser`** and paste `Parser.gs`.
4. Add three HTML files named exactly **`Index`**, **`Styles`**, **`Script`** and paste the matching files.
5. **Project Settings > Show "appsscript.json"**, then paste this repo's `appsscript.json`.
6. Reload the Sheet. An **AXO Tracker** menu appears. Run **AXO Tracker > Set up tabs** and approve the permissions.
7. In the **QAs** tab, list the QA names in column A (one per row). Put `FALSE` in column B to hide someone who left. Column C (`Shift`) is the QA's usual shift (Day, Mid or Night); the update form starts on that shift.

### 2. Slack sync (required: it is the only way AXOs get in)

The sync reads #axo-assignments as **you**, using a Slack user token. No bot joins the
channel and the workflow is not changed.

1. Go to <https://api.slack.com/apps> > **Create New App > From scratch**, pick your workspace.
2. **OAuth & Permissions > User Token Scopes**: add `groups:history` (private channel history)
   and `users:read` (to show names instead of user IDs).
3. **Install to Workspace** and approve. Copy the **User OAuth Token** (starts with `xoxp-`).
   If your workspace requires admin approval, the install button turns into a request.
4. Get the channel ID: open #axo-assignments in Slack > channel name > the ID is at the bottom
   of the About tab (starts with `C` or `G`).
5. In Apps Script **Project Settings > Script Properties**, add:

| Property | Value |
|---|---|
| `SLACK_USER_TOKEN` | the `xoxp-…` token |
| `SLACK_CHANNEL_ID` | the channel ID |
| `SLACK_NOTIFY_WEBHOOK` | optional: Incoming Webhook URL for #endorsement-npd-qa. Each new AXO is posted there (at most 8 per sync; backfills never post). Run `testNewAxoNotification` to check it. |
| `SLACK_BOT_TOKEN` | recommended: the app's `xoxb-…` Bot User OAuth Token (bot scope `chat:write`). With `SLACK_NOTIFY_CHANNEL` set, every post about an AXO goes in **one thread per AXO**: the new-AXO post is the parent, and ready-to-test alerts, assign/hand-over notices and QA updates reply under it. AXOs posted earlier by the webhook are found in the channel and replied under. Run `testThreadedPost` to check. The handover stays a top-level post. |
| `SLACK_NOTIFY_CHANNEL` | channel ID of #endorsement-npd-qa. With `SLACK_BOT_TOKEN`: where threads go. Without it and without a webhook: posts with the user token (needs the `chat:write` user scope). |
| `THREAD_QA_UPDATES` | optional, `off` stops QA updates being posted in AXO threads (they are only ever posted as thread replies, never top-level). |
| `SYNC_EVERY_MIN` | optional, default `3`: minutes between Slack syncs. |
| `SLACK_REPLY_WINDOW_DAYS` | optional, default `3`: how many days back each run re-checks for late "assigned to" replies |
| `READY_WINDOW_DAYS` | optional, default `14`: how many days of #axo-assignments threads are watched for "ready for testing" replies. Threads are re-read only when they get a new reply. |
| `CLOUD_TESTING_CHANNEL_ID` | optional: ID of #npd-cloud-testing (starts with `C`). Needs the `channels:history` user scope. Blank turns that channel off. |
| `TEST_DEPLOY_CHANNEL_ID` | optional: ID of a test channel read exactly like #npd-cloud-testing (e.g. #fake_deployment_requests). Signals there act on real AXOs. Blank turns it off. |
| `CLOUD_WINDOW_DAYS` | optional, default `3`: days of #npd-cloud-testing deploy requests to watch |
| `READY_NOTIFY_MAX_HOURS` | optional, default `24`: ready signals older than this are recorded but not posted |

6. In the Sheet: **AXO Tracker > Test Slack connection**. Check **Executions** in Apps Script:
   it should list the last few posts parsed as AXOs.
7. **AXO Tracker > Import last 30 days from Slack** (one-time backfill).
8. **AXO Tracker > Start auto-sync (every 3 min)**.

Keep the token private. It can read every private channel you are in, and it lives only in
Script Properties, which only editors of the script can see. Don't share edit access to the
script project. If the token leaks, revoke it from the Slack app page.

The web app shows the sync state in the top bar ("Synced 3 min ago", or the error if the last
run failed). Errors are also kept in the `SLACK_LAST_ERROR` property.

### 3. Deploy

1. **Deploy > New deployment > Web app**.
2. **Execute as: Me**. **Who has access: Anyone with Google account** (or your Workspace domain).
3. Copy the web app URL and share it with the QAs.

After code changes: **Deploy > Manage deployments > Edit > New version** to keep the same URL.
The sync trigger always runs the latest saved code.

## How parsing works

`Parser.gs` reads posts like:

```
Axo Number: 15611 - [Frontend] - Bug AXO: OTM: Importer Details Change after Ship Confirmation
Priority: High
Link: https://….axosoft.com/…
Additional Info: …
Raised By: @Name
Due Date: Nov 20, 2026
Client: …
Ticket Number: …
```

Labels can be bold, have or lack a colon, and sit on the same line as the value or the line
above it. Additional Info can run over several lines. A reply like
`@Dev assigned to Axo 15611 - …` sets the dev assignee. AXOs are de-duplicated by number:
a repeat post only fills in blank fields and never creates a second row or reopens
a closed AXO.

If the real workflow output differs from this, add a sample to `tests/parser.test.js`,
see what gets picked up, then adjust the label list at the top of `Parser.gs`.

## Ready for QA

Not every AXO is testable when it is posted: a dev fixes it, a BA checks it, then QA tests.
Each sync looks for the message that says an AXO is ready and posts it to #endorsement-npd-qa
(same webhook as new AXOs). The AXO card shows **Ready: Initial · 1006**,
**Ready: Develop · 8080**, or **Waiting on dev**, and the **Ready to test** queue lists AXOs
that are ready with no QA update since.

What counts as ready:

- **#axo-assignments thread replies** with a ready word and a system: `ready for testing in 1006`,
  `deployed to 1003` → Initial (systems 1001-1009). `Ok to move to Develop`, `8080 is updated`
  → Develop on 8080. The workflow's `Please assign a tester` reply counts too; the system comes
  from the dev's reply (it waits 10 minutes for one).
- **#npd-cloud-testing**: a deploy request that names the AXO (`AXO 15764 …`, `bugfix/axo-15766`)
  and a system, once a thread reply confirms it (`this is deployed`, `done`, `fyi @QA`). The
  request alone doesn't count.

Each ready post ends with `@mentions` of the QAs on the current shift (QAs tab **Shift**;
Day 5 AM-2 PM, Mid 1-10 PM, Night 10 PM-7 AM Manila; during an overlap everyone on either shift
is tagged). Their Slack IDs go in the QAs tab
**SlackId** column. A blank one is filled in automatically from Slack users the sync has seen
whose name starts with the QA's name (for example `Glenn - QA` for Glenn; a `- QA` account wins
over a dev with the same first name). Type an ID (`U…`, from Slack profile > ⋮ > Copy member ID)
to fix a wrong match. A QA with no ID is named in plain text. `READY_MENTION=off` turns it off.

Ignored: questions, lines with not / yet / will / requesting / please deploy / pending, replies
from people whose Slack name ends in `QA`, and closed AXOs. A post goes out when the stage or
system changes, or when a dev says it's ready again after a Failed update. The first sync after
install and all backfills only record; they never post. Each AXO keeps a link to the message
that matched, so QAs can check it.

To turn on #npd-cloud-testing: in api.slack.com/apps > NPD QA Tracker > OAuth & Permissions,
add `channels:history` under User Token Scopes, reinstall, paste the new token into
`SLACK_USER_TOKEN`, set `CLOUD_TESTING_CHANNEL_ID`, then run **AXO Tracker > Test
#npd-cloud-testing access**. Errors are kept in `CLOUD_LAST_ERROR` and never stop the main sync.

## Sheet tabs

- **AXOs**: one row per AXO. `State` is Active or Closed. `DevAssignees` is a JSON list.
  `Readiness` (initial / develop), `ReadySystem`, `ReadyAt`, `ReadySource` … hold the latest ready signal.
- **Updates**: one row per QA update. `Files` is a JSON list of `{name, url}`.
- **QAs**: names for the picker, usual shift, and Slack ID for on-shift mentions.

Avoid editing the AXOs and Updates tabs by hand while people are using the app.

## Local development

```
npm test           # parser + backend tests (Node 18+, no installs)
npm run preview    # http://localhost:8788 with dummy data, nothing saved
```

## Assigning an AXO to another QA

In an AXO's panel, **Assign** / **Reassign** next to *QA* opens a list of the QAs tab names.
Tick one or more; untick yourself to hand it over; untick all to clear it. The current list is in
the AXOs tab **AssignedQAs** column and every change is a row in the **Assignments** tab, shown in
the AXO's history. An assigned AXO shows in *My AXOs* only for the people it is assigned to, and
leaves *Ready to test* / *Newly created* for *Assigned to a QA*. Newly assigned QAs are @mentioned (QAs tab **SlackId**) in the AXO's thread.

## Queue workflow (2026-12-10)

- **Ready to test**: a dev/BA ready signal (Initial or Develop) and no QA assigned. Sorted
  Urgent/High first, then Medium, Low, unset; newest to become ready first within each.
- **Assigned to a QA**: any open AXO with an assigned QA. Assigning moves it out of Ready to test.
- **Newly created**: new AXOs from #axo-assignments with no ready signal, no QA and no update yet.
- A **redeploy** (another ready signal after an earlier one: a new stage or system, a ready after a
  Failed update, or the same system again more than 30 minutes later) clears the assigned QAs, logs
  it in the AXO's assignment history (by "Tracker") and posts the ready alert again, so the AXO is
  back in Ready to test. The first ready signal never clears an assignment.
- Picking a teammate in the Team panel always shows their active AXOs.
