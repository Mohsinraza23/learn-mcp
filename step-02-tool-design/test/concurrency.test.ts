import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The server answers both protocol versions: 2026-07-28 clients, and older
// (2025-11-25) clients through the handler's stateless legacy path.
const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";

type GreetResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent: { greeting: string };
};

// Sends one tools/call request to the Worker's /mcp endpoint, the way a
// client of that protocol version would over Streamable HTTP.
function callGreet(protocolVersion: string, name: string, id: number): Promise<Response> {
  const params =
    protocolVersion === MODERN
      ? {
          name: "greet",
          arguments: { name },
          // 2026-07-28 has no handshake: every request carries this metadata.
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        }
      : { name: "greet", arguments: { name } };

  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real HTTP client always sends Host, and the handler checks it against
      // its allowed local hostnames. This in-process call does not add one.
      Host: "localhost",
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": protocolVersion,
      ...(protocolVersion === MODERN ? { "Mcp-Method": "tools/call", "Mcp-Name": "greet" } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }),
  });
}

// Modern responses are plain JSON. Legacy responses are a server-sent event
// stream whose `data:` line holds the same JSON-RPC message.
async function readMessage(response: Response): Promise<{ id: number; result: GreetResult }> {
  const text = await response.text();
  if (!response.headers.get("Content-Type")?.includes("text/event-stream")) {
    return JSON.parse(text);
  }
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  if (!data) throw new Error(`No data line in event stream: ${text}`);
  return JSON.parse(data.slice("data: ".length));
}

describe.each([MODERN, LEGACY])("protocol %s", (protocolVersion) => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    // Exact-match names, so "Tester 1" cannot pass by appearing in "Tester 10".
    const names = Array.from({ length: 20 }, (_, i) => `Tester ${i + 1}`);

    // Start all 20 before awaiting any, so the requests overlap.
    const responses = await Promise.all(
      names.map((name, i) => callGreet(protocolVersion, name, i + 1)),
    );

    for (const [i, response] of responses.entries()) {
      expect(response.status).toBe(200);

      const message = await readMessage(response);
      const expected = `Hello, ${names[i]}! Nice to meet you.`;

      expect(message.id).toBe(i + 1);
      expect(message.result.isError).toBeUndefined();
      expect(message.result.content).toEqual([{ type: "text", text: expected }]);
      expect(message.result.structuredContent).toEqual({ greeting: expected });
    }
  });
});
