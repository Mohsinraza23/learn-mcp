import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Schemas are fixed and hold no request data, so they are safe in module scope.
const greetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("Name of the person to greet, 1 to 100 characters, e.g. 'Ayesha'."),
});

const greetOutput = z.object({
  greeting: z.string().describe("The complete greeting."),
});

const getTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "IANA time zone name, e.g. 'Asia/Karachi' or 'America/New_York'. Defaults to 'UTC'.",
    ),
});

const getTimeOutput = z.object({
  timezone: z.string().describe("Time zone used for localTime."),
  localTime: z.string().describe("Current date and time in that time zone."),
  utcTime: z.string().describe("The same moment in UTC, in ISO 8601 format."),
});

// Both tools only return a value: they change nothing and call no outside service.
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};

// The handler calls this for every request. A fresh server each time means one
// caller's data can never leak into another caller's response.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a short, friendly English greeting for one named person. Does not send the greeting to anyone.",
      inputSchema: greetInput,
      outputSchema: greetOutput,
      annotations: readOnly,
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Nice to meet you.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description:
        "Returns the current date and time in one IANA time zone, or in UTC if none is given. Does not convert past or future times.",
      inputSchema: getTimeInput,
      outputSchema: getTimeOutput,
      annotations: readOnly,
    },
    async ({ timezone = "UTC" }) => {
      const now = new Date();
      let localTime: string;

      try {
        localTime = new Intl.DateTimeFormat("en-GB", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: timezone,
        }).format(now);
      } catch (error) {
        // Intl throws RangeError for an unknown time zone. Anything else is a bug.
        if (!(error instanceof RangeError)) throw error;
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${timezone}". Use an IANA name such as "Asia/Karachi" or "America/New_York", or leave timezone out for UTC.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: `Current time in ${timezone}: ${localTime}` }],
        structuredContent: { timezone, localTime, utcTime: now.toISOString() },
      };
    },
  );

  return server;
}
