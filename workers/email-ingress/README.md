# Email Worker (`aqd-agent-email`)

A small Cloudflare Worker with two jobs for the personal agent platform:

| Direction | Entry | What it does |
| --- | --- | --- |
| Inbound | `email()` | Email Routing hands it mail for the shared agent address. It reads the raw MIME once (at most 512 KiB is sent on), signs a JSON body with the **ingress** credential, and POSTs it to the app's `/api/platform/ingress/email`. |
| Outbound | `fetch()` | The platform worker POSTs a signed `/send`. The Worker checks the signature, validates the body, builds a `text/plain` message from the agent address, and sends it through the `SEND_EMAIL` binding. |

The wire formats and the signing scheme are in [docs/platform/ARCHITECTURE.md](../../docs/platform/ARCHITECTURE.md), "Email ingress protocol". The Worker has no dependencies. `src/signing.ts` is a byte-identical copy of `lib/platform/mail/signing.ts` (a Worker bundle cannot import from `lib/`); `test/platform-transport-worker-signing.test.ts` at the repository root fails if the two differ.

## Behavior

**Inbound (`handleEmail`)**

- Reads `message.raw` once. The first 512 KiB is kept; every byte is hashed (SHA-256, streamed with the runtime's `DigestStream`) and counted, so `rawSize` and `rawSha256` describe the whole message. A larger message goes as `raw: null, truncated: true`. A message past 64 MiB is refused with `setReject`.
- `cfAuthenticationResults` is the **first** `Authentication-Results` field, read in order from the raw headers. It is not `message.headers.get(...)`: Cloudflare's docs warn that `Headers` joins repeated fields, so there is no telling where Cloudflare's field ends. `null` means the message had none.
- The app answers `2xx`: done. Anything else, including `400` and `401`, or a network error: the handler **throws**, and Cloudflare answers the sender with a temporary SMTP failure so it retries. The app deduplicates redeliveries. A `400` or `401` can only mean the Worker and the app disagree (a secret or key id changed on one side, a clock past the 5 minute window, a version mismatch), never a fault of the sender, so it must not bounce real mail while you fix the configuration. Only a message over the Worker's own size limit is rejected permanently (`message.setReject(...)`).

**Outbound (`handleFetch`)**

- `GET /health` is `200`. `POST /send` is described below. Everything else is `404`.
- The signature is verified before the body is parsed: key id, a 5 minute clock window, a 1 MiB body cap, and a constant-time comparison. A failure is `401` with no detail.
- `from` must be `AGENT_ADDRESS`. `to` must be a plain ASCII address (no quotes, angle brackets, spaces, commas, or control characters). The subject is one bounded line (no CR, LF, or other control characters). Unknown fields are refused. Failures are `400`.
- The message is `text/plain; charset=utf-8` with a base64 body (CRLF line breaks), an RFC 2047 encoded subject when it is not plain ASCII, `Date`, a generated `Message-ID` on the agent domain, and `X-AQD-Effect: <effectKey>`. The text only ever appears base64-encoded, so it cannot add a header.
- `200 { accepted: true, messageId }` uses the id the binding reports, or the `Message-ID` it wrote. If the binding throws, the answer is `502 { accepted: false, error }` and the app records the outcome as **unknown** (it cannot tell whether anything was handed to Cloudflare).

## Setup

Prerequisites: the zone has Email Routing enabled, the agent address has a routing rule to this Worker, and every destination the agent may forward to is a verified destination address (the `send_email` binding sends to verified addresses; to pin it further, add `allowed_destination_addresses` to the binding in `wrangler.jsonc`).

1. Edit `wrangler.jsonc` `vars`: `INGRESS_URL` (the app's ingress route), `INGRESS_KEY_ID`, `SEND_KEY_ID`, `AGENT_ADDRESS`. They must match the app's `AQD_EMAIL_INGRESS_KEY_ID`, `AQD_EMAIL_SEND_KEY_ID`, and `AQD_AGENT_EMAIL_ADDRESS`.
2. Set the two secrets (each at least 32 bytes, and different from each other):

   ```sh
   cd workers/email-ingress
   wrangler secret put INGRESS_SECRET   # the app's AQD_EMAIL_INGRESS_SECRET
   wrangler secret put SEND_SECRET      # the app's AQD_EMAIL_SEND_SECRET
   ```

3. Deploy (`wrangler deploy`), point the routing rule at the Worker, and set `AQD_EMAIL_SEND_URL` in the app to the Worker's `/send` URL and `AQD_MAIL_TRANSPORT=cloudflare-worker`.

Secrets are never in `wrangler.jsonc`. `.dev.vars` is git-ignored.

`compatibility_date` is `2026-06-01` so the local runtime shipped with wrangler 4.105 can start it. Raise it when you upgrade wrangler.

## Tests

```sh
npm test                                   # includes workers/email-ingress/test/*.test.ts
npx tsc --noEmit -p workers/email-ingress  # typecheck the Worker (the root typecheck excludes workers/)
```

The tests run under Node with `tsx` against `src/handlers.ts`, with fakes for `fetch`, `EmailMessage`, and the digest stream. `src/index.ts` is the only file that imports the Workers runtime.

### Local integration check

With `wrangler dev` and a local `.dev.vars` holding throwaway test secrets (`INGRESS_URL` pointing at a local HTTP server that verifies the signature):

```sh
cd workers/email-ingress
wrangler dev --local --port 8788
# inbound: the local email trigger takes the raw message as the body (the simulator limits it to 1 MiB)
curl -X POST --data-binary @message.eml "http://127.0.0.1:8788/cdn-cgi/handler/email?from=alice%40example.com&to=agent%40agents.example.com"
# outbound: POST a body signed with SEND_SECRET to http://127.0.0.1:8788/send
```

Notes from running it: workerd does not implement `fetch(..., { redirect: "error" })`, so the Worker uses `"manual"` and treats any non-2xx answer as a failure; the local simulator requires a `Message-ID` on inbound mail.
