// A small webhook receiver for scripts/try-events.ts: what a client such as
// ChatGPT does on its side. Every client that takes webhooks must do these
// four things, in this order:
//   1. check the signature over the raw body, before reading anything in it
//   2. refuse an old timestamp, so a recorded request can't be sent again later
//   3. answer the one-time challenge, which proves it wants the events
//   4. drop an event whose webhook-id it has already seen
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";

export interface ReceivedEvent {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, string | null>;
  cursor: string;
}

const MAX_AGE_SECONDS = 5 * 60;
const MAX_BODY_BYTES = 64 * 1024;

export interface Answer {
  status: number;
  body?: string;
}

type Headers = Record<string, string | string[] | undefined>;

export function webhookHandler(secret: string, on: { event(event: ReceivedEvent): void; note(text: string): void }) {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const seen = new Set<string>();

  return (headers: Headers, raw: string): Answer => {
    const header = (name: string) => String(headers[name] ?? "");
    const [id, sentAt] = [header("webhook-id"), header("webhook-timestamp")];

    const expected = createHmac("sha256", key).update(`${id}.${sentAt}.${raw}`).digest();
    const signed = header("webhook-signature")
      .split(" ")
      .filter((s) => s.startsWith("v1,"))
      .some((s) => {
        const given = Buffer.from(s.slice(3), "base64");
        return given.length === expected.length && timingSafeEqual(given, expected);
      });
    if (!signed) {
      on.note("Refused a request with a wrong signature.");
      return { status: 401 };
    }
    if (!(Math.abs(Date.now() / 1000 - Number(sentAt)) <= MAX_AGE_SECONDS)) {
      on.note("Refused a request with an old timestamp.");
      return { status: 401 };
    }

    const body = JSON.parse(raw) as ({ type: "verification"; challenge: string } | { type?: undefined }) & Partial<ReceivedEvent>;
    if (body.type === "verification") {
      on.note("Answered the server's challenge.");
      return { status: 200, body: JSON.stringify({ challenge: body.challenge }) };
    }
    // Still a success: the server only needs to know it can stop sending.
    if (seen.has(id)) {
      on.note(`Ignored a duplicate of ${id}.`);
      return { status: 204 };
    }
    seen.add(id);
    on.event(body as ReceivedEvent);
    return { status: 204 };
  };
}

// Listens on this computer only. The tunnel is what makes it reachable.
export function startReceiver(handle: ReturnType<typeof webhookHandler>): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      let answer: Answer;
      try {
        answer = handle(request.headers, Buffer.concat(chunks).toString("utf8"));
      } catch {
        answer = { status: 400 };
      }
      response.writeHead(answer.status, { "content-type": "application/json" }).end(answer.body);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address ? address.port : 0 });
    });
  });
}
