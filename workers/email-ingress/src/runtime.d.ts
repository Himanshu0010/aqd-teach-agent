// The few Workers runtime APIs the entry point uses, declared locally so the Worker typechecks without adding
// @cloudflare/workers-types to the repository.

declare module "cloudflare:email" {
  export class EmailMessage {
    constructor(from: string, to: string, raw: string | ReadableStream);
    readonly from: string;
    readonly to: string;
  }
}

/** A hash you pipe bytes into, from the Workers runtime. */
declare class DigestStream extends WritableStream<ArrayBuffer | ArrayBufferView> {
  constructor(algorithm: string);
  readonly digest: Promise<ArrayBuffer>;
}

interface Crypto {
  DigestStream: typeof DigestStream;
}
