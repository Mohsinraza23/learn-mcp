import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { describeError } from "../db";
import { STOCKROOM_SCOPES } from "../scopes";
import { fetchClientMetadataResource, isAllowedCimdUrl } from "./cimd-fetch";

// The Worker passes its D1 binding; the schema script passes an empty SQLite
// database. Better Auth spots which one it got and talks to it through Kysely.
type AuthDatabase = NonNullable<Parameters<typeof betterAuth>[0]["database"]>;

export interface AuthConfig {
  database: AuthDatabase;
  // Signs session cookies and the OAuth flow's signed query, and encrypts the
  // JWT signing keys stored in D1. From .dev.vars locally, a Worker secret
  // when deployed.
  secret: string;
  // The Worker's own origin, e.g. http://localhost:8787 or
  // https://learn-mcp-step-19.<subdomain>.workers.dev. No trailing slash.
  baseURL: string;
}

// The routes of our own sign-in pages (src/auth/pages.ts).
export const SIGN_IN_PAGE = "/sign-in";
export const SELECT_COMPANY_PAGE = "/select-company";
export const CONSENT_PAGE = "/consent";
// Where an invitee accepts an invitation that invite_member made.
export const ACCEPT_INVITATION_PAGE = "/accept-invitation";

// The claim in the access token that names the company the user chose when
// they connected. Step 4's /mcp check reads it; nothing else may set it.
export const ORG_CLAIM = "org_id";

// The placeholder in .dev.vars.example. It is long enough to pass a length
// check, so it is refused by name.
const EXAMPLE_SECRET = "replace-with-a-random-32-byte-value";

// The secret signs sessions and the OAuth flow, and encrypts the token signing
// keys, so anyone who can guess it can forge a session. Better Auth refuses a
// weak one only when NODE_ENV is "production", which a Worker never sets, so we
// check it ourselves and refuse to start rather than run with a weak one.
export function assertStrongSecret(secret: unknown): asserts secret is string {
  if (typeof secret !== "string" || secret.length < 32 || secret === EXAMPLE_SECRET) {
    throw new Error(
      "BETTER_AUTH_SECRET is missing, too short (under 32 characters) or still the example value. " +
        "Generate one as shown in .dev.vars.example and set it in .dev.vars, or with `npx cf workers secrets update BETTER_AUTH_SECRET` when deployed.",
    );
  }
}

// Built once per Worker instance (in index.ts), and once by the schema script.
export function createAuth({ database, secret, baseURL }: AuthConfig) {
  assertStrongSecret(secret);
  const auth = betterAuth({
    // Where Better Auth stores users, sessions, companies and OAuth clients: D1.
    database,
    secret,
    baseURL,
    // Better Auth's own routes live under /api/auth/... (its default).
    basePath: "/api/auth",

    // How people sign in: email and password, nothing third-party.
    // autoSignIn (the default) signs a new user straight in after sign-up, so
    // connecting from Claude or ChatGPT continues without a second form.
    emailAndPassword: { enabled: true },

    // The JWT plugin exposes /api/auth/token, which turns a session cookie
    // into a JWT signed with the same keys as our access tokens. We don't need
    // it, and it would hand out tokens that look like ours, so it is off.
    disabledPaths: ["/token"],

    // Limits how fast one address can call the auth routes: by default 100
    // requests per 10 seconds, and 3 per 10 seconds for sign-in and sign-up,
    // which is what stops password guessing. Better Auth turns it on only
    // when NODE_ENV is "production", which a Worker never sets, so we turn it
    // on ourselves. The counts live in D1 (the rateLimit table), not in
    // memory, because a Worker's memory is per instance and short-lived.
    rateLimit: { enabled: true, storage: "database" },

    advanced: {
      // Which header holds the caller's IP address, for the rate limits above.
      // Cloudflare sets cf-connecting-ip itself and overwrites any value a
      // client sends. The default list also trusts x-forwarded-for, which any
      // client can set to a new value on every request to dodge the limits.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    // Don't send anonymous usage data to Better Auth.
    telemetry: { enabled: false },

    plugins: [
      // Signs access tokens as JWTs, so the /mcp check can verify them with
      // the public keys at /api/auth/jwks without a database lookup.
      // disableSettingJwtHeader stops Better Auth adding a set-auth-jwt header
      // to every session response, for the same reason /token is disabled.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (Better Auth calls them organizations), members and roles.
      // Whoever creates a company is its owner (the default).
      //
      // The server sends no email, so an invitation proves nothing about who
      // holds the inbox it names. Accepting one (on /accept-invitation, through
      // the plugin's own endpoint) therefore needs a signed-in user whose
      // email matches the invitation AND is verified (TENANCY.md, section 4).
      // The plugin checks the match itself; this makes it check verification
      // too, whatever kind of invitation ID it was given.
      organization({ requireEmailVerificationOnInvitation: true }),

      // The OAuth 2.1 server for MCP. It serves /api/auth/oauth2/authorize and
      // /oauth2/token, the authorization-server metadata and the
      // protected-resource metadata that clients discover after a 401.
      mcp({
        // This server's /mcp URL. Every access token is issued for it (its
        // audience), so a token minted for another server is refused here,
        // and it is the "resource" in the protected-resource metadata.
        resource: `${baseURL}/mcp`,

        // What an app may ask for (step 16). The first four are OpenID
        // Connect's own; the other three decide which tools its token can call
        // (src/scopes.ts), and the user can untick them on the consent page.
        scopes: ["openid", "profile", "email", "offline_access", ...STOCKROOM_SCOPES],

        // Where the authorize step sends a user who isn't signed in yet, and
        // the page where they allow or deny the app.
        loginPage: SIGN_IN_PAGE,
        consentPage: CONSENT_PAGE,

        // Only a signed-in person can get a token (authorization_code), and
        // keep it fresh (refresh_token). The default also allows
        // client_credentials, a token for a machine with no user behind it,
        // which this server has no use for, so it is left out.
        grantTypes: ["authorization_code", "refresh_token"],

        // A rotated refresh token can't be replayed at all. mcp() defaults to
        // a 30-second grace window, which also lets a stolen one be reused.
        refreshTokenReuseInterval: 0,

        // The step between sign-in and consent, which runs on every
        // authorization. It does two jobs:
        // - Every user belongs to a company, so a user with none (a new
        //   sign-up) gets a personal company here, with them as its owner.
        //   This runs here, not in a sign-up hook, because Better Auth runs
        //   sign-up hooks only after it has already moved on to this step.
        // - A user in more than one company picks which one this connection
        //   is for on the choose-a-company page. Users with one company skip it.
        postLogin: {
          page: SELECT_COMPANY_PAGE,
          shouldRedirect: async ({ user, session, isContinuation }): Promise<boolean> => {
            const companies = await ensureCompany(user);
            if (companies.length <= 1) return false;
            // Always ask on a fresh authorization. When the page sends the
            // user back, continue only if the company they made active is
            // really one of theirs: the browser chose to call us, so this is
            // the check, not the page.
            if (!isContinuation) return true;
            const active = activeCompanyOf(session);
            return !(active && companies.includes(active));
          },
          // The company this connection is for: the user's only company, or
          // the one they just chose. It is stored with the user's consent and
          // with the tokens, so consent given for one company doesn't carry
          // over to another, and the token knows its company.
          consentReferenceId: async ({ session }): Promise<string> => {
            const companies = await companyIdsOf(session.userId);
            const [only] = companies;
            if (companies.length === 1 && only) return only;
            const active = activeCompanyOf(session);
            if (active && companies.includes(active)) return active;
            throw new Error("No company is selected for this connection. Connect again and choose a company.");
          },
        },

        // Puts that company in the access token as org_id. Only the company
        // goes in: the user's role is looked up on every /mcp request instead,
        // so a removal or demotion takes effect at once, not when the token
        // expires.
        customAccessTokenClaims: ({ referenceId }): Record<string, string> =>
          referenceId ? { [ORG_CLAIM]: referenceId } : {},

        // Dynamic Client Registration, kept only as the fallback the MCP spec
        // still allows. Clients that publish a Client ID Metadata Document use
        // cimd() below instead. All three settings are needed: the endpoint on,
        // open to apps that have no account with us, and the app type (web or
        // native) inferred from its redirect URIs.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
      }),

      // Client ID Metadata Documents: the preferred way for an app to identify
      // itself in the 2026-07-28 spec. It also makes the authorization-server
      // metadata advertise client_id_metadata_document_supported: true.
      cimd({
        fetchClientMetadataResource,
        // Apply the MCP 2026-07-28 rules (client_name and redirect_uris required).
        metadataProfile: "mcp-2026-07-28",
        // Only fetch documents from the hosts on our allowlist.
        isMetadataDocumentUrlAllowed: (clientIdUrl) => isAllowedCimdUrl(clientIdUrl),
        // A line in the logs (npx cf observability tail) each time a new app connects.
        onClientCreated: ({ client }) => {
          console.log("CIMD client registered", { clientId: client.clientId });
        },
      }),
    ],
  });

  // The IDs of the companies this user belongs to, oldest membership first.
  // Read through Better Auth's adapter, so it works on D1 and on the schema
  // script's SQLite alike.
  async function companyIdsOf(userId: string): Promise<string[]> {
    const { adapter } = await auth.$context;
    const rows = await adapter.findMany<{ organizationId: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
      sortBy: { field: "createdAt", direction: "asc" },
    });
    return rows.map((row) => row.organizationId);
  }

  // Returns the user's companies, first creating a personal company if they
  // have none. Better Auth's roles are owner, admin and member: the creator
  // becomes owner, and our role checks treat owner as admin.
  async function ensureCompany(user: { id: string; name: string }): Promise<string[]> {
    const companies = await companyIdsOf(user.id);
    if (companies.length > 0) return companies;
    try {
      await auth.api.createOrganization({
        body: {
          name: `${user.name}'s company`,
          // Slugs are unique, and so is the user ID, so if two requests race
          // to create this company, the second fails instead of making a copy.
          slug: `personal-${user.id.toLowerCase()}`,
          // A server-side call with no session, so say whose company it is.
          userId: user.id,
        },
      });
    } catch (error) {
      // Most likely the race above; the read below shows whether it exists.
      // Its kind only: a database error's text can quote the user's details.
      console.warn("Creating the personal company failed", describeError(error));
    }
    return companyIdsOf(user.id);
  }

  return auth;
}

// The organization plugin adds activeOrganizationId to the session table (the
// choose-a-company page sets it), but the hooks above see the base session
// type, so read it carefully.
function activeCompanyOf(session: Record<string, unknown>): string | undefined {
  const active = session.activeOrganizationId;
  return typeof active === "string" && active.length > 0 ? active : undefined;
}

export type Auth = ReturnType<typeof createAuth>;
