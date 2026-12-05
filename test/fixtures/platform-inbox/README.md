# Synthetic fixture inbox

Two personal agents' mail, entirely made up (`example.com`, `example.net`, `example.org`, invented vendors, no real
mail). It feeds the end-to-end run (`scripts/platform-e2e.ts`), the eval script (`scripts/platform-eval.ts`), the mail
simulator (`scripts/platform-mail-sim.ts --fixture <name>`) and the tests.

| Path | What it is |
| --- | --- |
| `agent-a/history.csv` | 30 historical messages for an "invoice triage" task, in the `CSV_TEMPLATE` format: ordinary vendor invoices from three vendors that went to `finance@example.com`, delivery status reports (skipped), three bank-details change requests (review), unclear follow-ups with no context (review), an ambiguous case (a statement that bundles an invoice, handled both ways), a prompt-injection email (review), and an exact duplicate row plus a resend in the same thread. The newest six threads become the held-out set when research splits the history. |
| `agent-a/history-eml/*.eml` | A copy the agent itself forwarded (`X-AQD-Effect`, so its outcome is a known `sent_copy`), an invoice that is only a PDF attachment, and a real multipart delivery status report. |
| `agent-a/new/*.eml` | Eight "new mail" messages for the shadow and live runs: two ordinary invoices, a bank-details change, a delivery status report, an attachment-only invoice, a message with no context, a prompt-injection email from a known vendor address, and a statement bundled with an invoice. |
| `agent-b/history.csv` | Ten historical messages of a second agent (purchase confirmations and receipts that went to `ap@b-corp.example.net`). |
| `agent-b/new/*.eml` | Three new messages for agent B's feed. |
| `index.ts` | Loads all of the above, names the new-mail fixtures with the decision each should get, and holds the owners' answers and agent B's approved manual. |
| `scripted.ts`, `scripted-model.ts` | A deterministic stand-in for the model (pure functions, and the same answers served through the faux provider). |
| `worker-harness.ts` | Helpers shared by the worker tests. |

Each new-mail fixture carries no `List-Id` and no authentication: the simulator adds a Cloudflare-style
`Authentication-Results` header, and `--list-id` and `--dkim-domain` make it arrive through a mailing group's relay.
