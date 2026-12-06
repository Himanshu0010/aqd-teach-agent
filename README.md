# aqd-teach-agent

Teach an AI agent a browser task by doing it once. The Next.js app records the demo in Steel Cloud and uses Flue to turn it into a reusable skill.

```text
teach ──► compile ──► edit ──► run
you do it     Flue compiler     you fix the      Flue LLM agent follows the
in Steel's    writes plain      instructions     instructions in a fresh Steel
live view     instructions      if needed        browser, asking you when needed
```

Flue uses your demonstration and narration to build instructions. During a run the agent reads the skill and adapts to the page it sees.

## Try it

```sh
npm install
cp .env.example .env     # STEEL_API_KEY and ANTHROPIC_API_KEY; OPENAI_API_KEY to transcribe your voice
npm run provision:test-users -- +12025550100 +12025550101 +12025550102
npm run dev              # http://127.0.0.1:4310
```

Needs Node >= 22.19.

Pass your testers’ phone numbers in international format. Provisioning creates one random password per account and writes the passwords to `runs/.auth/test-user-credentials.json` with owner-only file permissions. Give each tester their own password privately. Provisioning preserves existing accounts and browser profiles. Use HTTPS for a hosted installation.

1. **Open the browser.** Sign in with a test phone number and password. Select **Open browser** in the workspace, optionally enter a starting URL, then open the session. Sign in to the website or explore while recording is off. Select **Close browser** to save the session’s sign-in state and exit.
2. **Teach.** Select **Start teaching** when you reach the page where the demonstration should begin. Use **Add voice narration** if you want to describe the task. Select **Stop and save** to close the browser and save the recording.
3. **Compile.** Flue saves the recording as an editable skill under **Your skills**. If compilation fails, open the saved recording to retry.
4. **Edit.** Open the saved teaching and click **Edit SKILL.md** to edit the file directly. Keep the generated skill name in the frontmatter, preview the Markdown, and click **Save changes**. Use **Edit settings** for the starting page, inputs, and required approvals. Rebuilding from the recording preserves a customized skill file.
5. **Run.** Open the **Run** tab, fill in any task inputs, and press **Start run**. The runner snapshots the saved skill file and opens a new Steel session with your browser profile.

What you see during a run: the live view of the browser (watch only), a log of every action with the model's reason, and a status badge.

- **Approvals.** Before anything that submits, pays, sends, signs or deletes, the run stops and shows **Approve / Decline**. Auto-approve is off unless you tick it.
- **Take over.** When a website requires a new sign-in, CAPTCHA, or verification code, the agent can give you control. Complete the step in the live browser, then click **I’ve done it**. Steel saves the updated profile when the run closes.
- Select **End browser session** above the live browser to stop the run. The browser closes when a run ends. Its summary, final URL and final screenshot remain available.

Steel's practice login works for a first try: `https://steel.dev/practice/login`, user `tomsmith`, password `SuperSecretPassword!`.

## How it works

Each saved teaching has a Flue-compatible `SKILL.md` under `runs/<teaching-id>/skills/<skill-name>/`. The dashboard saves direct edits into that file. Settings changes regenerate generated files and preserve customized files. The runner mounts the chosen skill through Flue’s `useSkill`. Existing recordings without an owner are still available through the local scripts.

Browser sign-ins are stored in the account’s Steel profile. A site can expire its session or require a fresh verification code. Complete those prompts in the live browser and keep passwords and codes out of voice narration.

| Part | Files | What it does |
|---|---|---|
| Teach | `lib/teach.ts`, `lib/recorder.js` | Records browser steps and masks values on recognized sign-in and verification fields. |
| Compile | `agents/compiler.ts`, `lib/compile.ts`, `lib/task-schema.ts` | A Flue agent (`COMPILE_MODEL`, default `anthropic/claude-opus-5-5`) reads the trail and narration and saves a `TaughtTask` with the `save_task` tool. A model failure surfaces its reason (`Compile failed: ...`); a timeout cancels the model run. |
| Edit | `app/components/TaskEditor.tsx`, `PUT /api/procedures/<id>` | Server-validated edits: http(s) start URL, non-empty title and instructions, 200 KB body limit. |
| Run | `agents/runner.ts`, `lib/runs.ts`, `lib/run-prompt.ts` | A separate Flue instance loads the selected saved skill and operates the user’s Steel session. |
| Browser tools | `lib/browser-tools.ts`, `lib/guards.ts` | Playwright on the run's current page: snapshot, click, type, select, check, press, navigate, back, wait, switch tab. Secrets are typed by code and redacted everywhere. 120 actions at most. |
| Control tools | `lib/run-tools.ts` | `request_approval`, `ask_person`, `finish_run`. They end the turn; the person's answer arrives later as a signal. |
| UI + API | `app/` | Procedure list, teach screen, instructions view and editor, run panel; route handlers under `app/api/`. |

Everything for a session is saved under `runs/` (git-ignored): `steps.json`, `narration.*`, `task.json` (the instructions) and `instructions.md`. Finished runs write `runs/run-<id>/run.json` and `final.png`. Sessions taught before the instructions format have `procedure.json`; they are converted on read, shown as "legacy", and can be rebuilt.

## Self-hosting

For a self-hosted deployment, run `npm run build` and `npm start` from the application directory. Set `AQD_RUNS_DIR` to a persistent directory writable by the app user. It holds accounts, browser profile links, teachings, and run files. Keep one app process per data directory because live browser connections are held in memory. Keep the web server on loopback when publishing it through a Cloudflare Tunnel. A Quick Tunnel generates a temporary HTTPS address that can change when the tunnel process restarts. The pilot's own VM deployment (scripts, units, first deploy, rollback, logs, secrets) is in [docs/platform/DEPLOY.md](docs/platform/DEPLOY.md).

## WhatsApp

Run `npm run whatsapp` alongside the app on the same host. Give both processes the same random `AQD_WHATSAPP_RPC_TOKEN` and persistent `AQD_RUNS_DIR`. Set `AQD_PUBLIC_URL` to the dashboard’s HTTPS address for browser handoffs. Pair a dedicated bot account in **WhatsApp → Linked devices → Link a device** using the QR image at `$AQD_RUNS_DIR/.whatsapp/qr.png`. Keep the QR image and WhatsApp authentication database private.

Each tester can describe a task in WhatsApp. The agent chooses one of their saved skills, asks when a required fact is missing, and continues from conversational replies. Routine actions can run directly. When an action needs approval, the agent shows the proposed action and its details, including the full draft for an email. The agent understands replies in the user's own words, and changed proposals require fresh approval. Open **WhatsApp runs → Watch browser** in the signed-in dashboard and use **Take over** and **Resume agent** to switch control.

Set `AQD_WHATSAPP_DATABASE_URL` on the worker to store conversation history and pending state in PostgreSQL. On startup, the worker imports any existing chat JSON files into the database.

## Personal agent platform

Each person has one personal agent. They narrate a task ("this is my invoice inbox, this is how I want it triaged"), the agent studies a sample of past mail, asks its clarifying questions in one batch, and proposes a short operating manual. Once the person signs it off, the agent runs on its own: first in **shadow** mode (it logs what it would have done), then **live** (it forwards mail to the recipients the person approved, never replies), and the person can pause it at any time. One shared WhatsApp number and one shared email address route each message to the right person's agent. The full design is in [docs/platform/ARCHITECTURE.md](docs/platform/ARCHITECTURE.md).

Set `AQD_PLATFORM_DATABASE_URL` (PostgreSQL) and the platform variables in `.env.example`, then run `npm run platform:migrate` once (the worker also applies pending migrations when it starts) and keep `npm run platform:worker` running beside the app. The worker leases the research, decision, send, and replay jobs the app queues and starts its own Flue runtime. To receive mail locally without Cloudflare, send it to the running app with the simulator:

```sh
npm run platform:mail-sim -- --list                                      # built-in fixture mails
npm run platform:mail-sim -- --fixture invoice-vendor --enroll-code aqd-enroll-...   # enrollment test message
npm run platform:mail-sim -- --fixture invoice-vendor --fresh-id         # the next mail from that feed
```

`npm run platform:e2e` runs the whole loop in process in about a second (two agents, the real worker, a scripted model, the signed ingress route, a fake mail transport) in a scratch schema of `AQD_PLATFORM_DATABASE_URL`, and prints a summary; `npm run platform:eval -- --corpus a` prints how a manual does on held-out mail (agreement, forward precision, review rate, per-rule counts). The synthetic fixture inbox behind both is in `test/fixtures/platform-inbox/`.

## Scripts

| Command | What it does |
|---|---|
| `npm run platform:migrate` | Apply pending platform migrations to `AQD_PLATFORM_DATABASE_URL` |
| `npm run platform:worker` | The platform job worker: research stages, mail decisions, sends, replay. Needs `AQD_AGENT_EMAIL_ADDRESS` (it refuses to start without it). SIGINT/SIGTERM stop it gracefully, waiting up to 60 s for running jobs, so allow a longer grace period under a supervisor; it logs a `worker.health` event every minute (structured JSON lines; see "Logs and traces" in docs/platform/ARCHITECTURE.md) |
| `npm run platform:ops -- status \| trace <id> \| agents \| agent <id> \| jobs \| retry <jobId> \| schedule-now <id> \| logs \| tail` | The operator's view of the running platform (metadata only, `--json` on every read) and its two audited controls; `logs`/`tail` print JSON log lines readably with trace, service, level and age filters. See "Operating it" in docs/platform/PILOT_RUNBOOK.md |
| `npm run platform:e2e [-- --real-model] [-- --keep]` | The whole personal-agent loop in process against PostgreSQL, with a readable summary. `--real-model` lets `PLATFORM_MODEL` answer instead of the scripted model |
| `npm run platform:eval -- --corpus a\|b` or `-- --version <id>` | Agreement, forward precision, review rate and per-rule counts of a manual on held-out mail |
| `npm run platform:mail-sim -- --fixture <name> \| --file x.eml` | Signs and POSTs a message to the ingress route, the local stand-in for the Email Worker (`--from`, `--to`, `--auth pass\|fail`, `--enroll-code`, `--list-id`, `--dkim-domain`, `--fresh-id`) |
| `npm run dev` / `npm start` | The app at http://127.0.0.1:4310 |
| `npm run smoke` | Recorder check on Steel's practice login (no Claude needed) |
| `npm run e2e` | Live: teach the practice login (simulated person), compile it, run it with the LLM, check it succeeded and no secret leaked |
| `npm run e2e -- form` | Live: teach a pizza order on `httpbin.org/forms/post`, compile it, run it with different customer details and `autoApprove` off. Checks that the run asked for approval before submitting, finished `succeeded`, and the final page shows the new customer's name |
| `npm run recompile -- <procedure id>` | Rebuild `task.json` from a session's saved steps and narration |
| `npm run run -- <procedure id> '{"input":"value"}' [--auto-approve]` | Run a saved task from the terminal; approvals asked on stdin. Secrets come from `SECRET_<NAME>`. Ctrl-C stops the run and releases the Steel session |
| `npm test` | Unit tests |
| `npm run typecheck` / `npm run build` | Types / production build |

The app's own Flue runtime (the WhatsApp chat selector, the compiler and the runner) keeps its state in memory by default (`FLUE_DB` unset means `:memory:`), because nothing in it is ever resumed and a chat turn carries the owner's context. Set `FLUE_DB` to a path only if you want the conversations kept in a file; nothing rotates or clears it, and an old `runs/flue.db` is deleted when the app starts without it. Scripts set `FLUE_DB=:memory:` themselves.

## Limits to know

- **Steel free plan: sessions end after 15 minutes.** Teaching is capped at 14; a run at 13.5 minutes (status `error`, "time limit"), 120 actions, and 10 minutes waiting for a person. Closing the tab mid-teach leaves the browser billing until the timeout.
- **Runs live in memory.** Restarting the server forgets live runs and a run cannot resume (its browser connection is in memory). Finished runs are still read from `runs/run-<id>/run.json`.
- **Google CAPTCHAs Steel's datacenter browsers.** The run then asks a person to take over the browser; it cannot solve them itself.
- **The approval guard goes by button name plus `approval_before`.** A click is refused unless a person approved it when its accessible name matches submit / send / pay / sign / delete / remove / confirm / place order / purchase / transfer / lodge / file. An approval names the action, covers one such click, only on the page where it was given, and lapses after three more actions other than typing, ticking, selecting and looking at the page. A harmless-sounding button that does something big is not caught: list it under "approval before" when you teach. Page text is treated as data, but prompt injection is not solved.
- **The model can still get things wrong.** Review the instructions before running.
- Each signed-in account has a separate profile. Complete the current teaching or run before opening another browser for that account. The server stores paths and ownership under `runs/`. Keep that directory on persistent storage if you redeploy the app.
- Steel stores the browser profile in its cloud. Owned sessions disable Steel video recording, and the app stores captured steps and any narration under `runs/`. Share test passwords and live viewer links privately.
- **`@earendil-works/pi-ai` and `pi-agent-core` are pinned to 1.4.0** with `overrides` in `package.json`, because pi-ai 1.7 breaks `@flue/runtime` 2.3.0 (`does not provide an export named 'Type'`). Remove the override when Flue supports newer versions.

## Not built yet

- **Writing it into an AQD matter** (a template or taught-procedure block, approval requests).
- **Narration timing.** The transcript is not aligned to step times.
