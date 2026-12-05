// Cloudflare Email Worker entry point: wires the runtime into the handlers.
//   email  inbound mail for the agent address, forwarded to the app's signed ingress endpoint
//   fetch  `POST /send` (signed by the app) and `GET /health`
import { EmailMessage } from "cloudflare:email";
import { handleEmail, handleFetch } from "./handlers";
import type { Deps, EmailMessageLike, Env, Sha256Stream } from "./types";

const deps: Deps = {
  fetch: (input, init) => fetch(input, init),
  EmailMessage,
  randomUUID: () => crypto.randomUUID(),
  newSha256: workersSha256,
};

/** SHA-256 over a stream of chunks with the runtime's native DigestStream, so a 25 MiB message costs no JavaScript hashing. */
function workersSha256(): Sha256Stream {
  const stream = new crypto.DigestStream("SHA-256");
  const writer = stream.getWriter();
  return {
    write: (chunk) => writer.write(chunk),
    async finish() {
      await writer.close();
      return Array.from(new Uint8Array(await stream.digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    },
  };
}

export default {
  async email(message: EmailMessageLike, env: Env): Promise<void> {
    // handleEmail throws for anything that should be retried; letting it propagate makes Cloudflare answer with a
    // temporary SMTP failure. It never catches, so no error is ever turned into a permanent rejection by accident.
    await handleEmail(message, env, deps);
  },

  fetch(request: Request, env: Env): Promise<Response> {
    return handleFetch(request, env, deps);
  },
};
