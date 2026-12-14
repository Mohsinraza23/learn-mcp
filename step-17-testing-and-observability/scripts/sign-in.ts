// Signs a local script in to the deployed server the way an MCP client does:
// OAuth with PKCE, in your browser. Your password never reaches the script,
// and the access token it returns stays in its memory. Used by try-events.ts
// and evals.ts.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

export class SignInError extends Error {}

export interface SignInOptions {
  base: string;
  // Shown on the consent page.
  clientName: string;
  // Ask for no more than the script uses.
  scope: string;
  openBrowser: boolean;
}

export async function signIn({ base, clientName, scope, openBrowser }: SignInOptions): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");

  let give: (code: string) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const code = new Promise<string>((resolve, reject) => {
    give = resolve;
    fail = reject;
  });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    const given = url.searchParams.get("code");
    const good = url.searchParams.get("state") === state && given;
    response.writeHead(good ? 200 : 400, { "content-type": "text/plain" }).end(good ? "Signed in. You can close this tab and go back to the terminal." : "Sign-in failed.");
    if (good) give(given);
    else fail(new SignInError(`Sign-in failed: ${url.searchParams.get("error") ?? "unexpected answer"}.`));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const redirect = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/callback`;

  try {
    const client = await postJson<{ client_id?: string }>(base, "/api/auth/oauth2/register", {
      client_name: clientName,
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
    if (!client.client_id) throw new SignInError("The server did not register this script. Is BETTER_AUTH_SECRET set?");
    const page = `${base}/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirect,
      scope,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: `${base}/mcp`,
    })}`;
    console.log(`Sign in here if the browser doesn't open by itself:\n${page}\n`);
    if (openBrowser) openPage(page);

    const response = await fetch(`${base}/api/auth/oauth2/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: await code,
        redirect_uri: redirect,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: `${base}/mcp`,
      }),
    });
    const { access_token } = (await response.json()) as { access_token?: string };
    if (!access_token) throw new SignInError(`The server gave no token (HTTP ${response.status}).`);
    console.log("Signed in.\n");
    return access_token;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function postJson<T>(base: string, path: string, body: unknown): Promise<T> {
  const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new SignInError(`${path} answered HTTP ${response.status}.`);
  return (await response.json()) as T;
}

function openPage(url: string): void {
  const [command, before] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler"]] : process.platform === "darwin" ? ["open", []] : ["xdg-open", []];
  spawn(command as string, [...(before as string[]), url], { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}
