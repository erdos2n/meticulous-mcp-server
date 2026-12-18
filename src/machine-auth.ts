/**
 * Device authorization for the Meticulous machine itself.
 *
 * Not to be confused with the OAuth/bearer auth in http.ts: that one controls
 * who may talk to this MCP server, this one lets the server talk to the machine.
 *
 * When `require_authorization` is on, the machine answers 401 to protected
 * /api/v1 routes unless they carry a device token. Getting one takes a tap on
 * the machine: ask (POST /auth/request), someone presses Allow, and the
 * resulting one-time code is traded for a token (POST /auth/token).
 *
 * The token lives in ~/.meticulous-mcp/machine-token.json (mode 0600). It is
 * never returned by a tool or logged.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { homedir, hostname } from "os";
import { dirname, join } from "path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const TOKEN_PATH = join(homedir(), ".meticulous-mcp", "machine-token.json");
const POLL_INTERVAL_MS = 1000;
// How long pair_machine blocks before handing back "still waiting". Kept well
// under common MCP client timeouts; polling continues in the background.
const TOOL_WAIT_MS = 20_000;

const DEVICE_NAME = `Meticulous MCP (${hostname()})`;

const PAIRING_REQUIRED =
  "The Meticulous machine requires authorization and this MCP server is not paired " +
  "(or its token was revoked). Call pair_machine while someone is at the machine to tap Allow.";

interface StoredToken {
  base_url: string;
  token: string;
  device?: { id: string; name: string };
  paired_at: string;
}

// ============================================================
// TOKEN STORE
// ============================================================

// Read on every call, so a pairing done by another process (stdio and HTTP
// servers share this file) is picked up without a restart. The token is only
// used for the address it was issued by.
function readToken(baseUrl: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(TOKEN_PATH, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    const stored = JSON.parse(raw) as StoredToken;
    return stored.base_url === baseUrl ? stored.token : undefined;
  } catch {
    console.error(`[machine-auth] ${TOKEN_PATH} is not valid JSON, ignoring it. Pair again to replace it.`);
    return undefined;
  }
}

function writeToken(stored: StoredToken) {
  mkdirSync(dirname(TOKEN_PATH), { recursive: true });
  const tmp = `${TOKEN_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(stored, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, TOKEN_PATH);
}

// ============================================================
// API CLIENT
// ============================================================

type ApiConstructor = new (options?: unknown, base_url?: string, token?: string) => any;

/** Fresh client carrying the stored token, with 401s turned into a usable message. */
export function createMachineApi(ApiClient: ApiConstructor, baseUrl: string): any {
  const api = new ApiClient(undefined, baseUrl, readToken(baseUrl));
  return new Proxy(api, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result = value.apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((err: any) => {
          if (err?.response?.status === 401) throw new Error(PAIRING_REQUIRED);
          throw err;
        });
      };
    },
  });
}

// ============================================================
// PAIRING
// ============================================================

type Outcome = { state: "paired" | "failed"; message: string };

// Module-level because the HTTP server builds a new McpServer per request.
let pending: Promise<Outcome> | undefined;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function describeError(res: any): string {
  const { error, description, data } = res.data ?? {};
  const retryAfter = res.headers?.["retry-after"];
  return [
    `HTTP ${res.status}`,
    data?.code,
    error,
    description,
    retryAfter && `retry after ${retryAfter}s`,
  ].filter(Boolean).join(" - ");
}

const UNSUPPORTED =
  "This machine's firmware does not have device authorization yet, so there is nothing to pair. " +
  "All tools keep working without a token.";

async function exchangeCode(api: any, baseUrl: string, code: string): Promise<Outcome> {
  const res = await api.exchangePairingCode(code, DEVICE_NAME);
  if (res.status === 404) return { state: "failed", message: UNSUPPORTED };
  if (res.status !== 200) {
    return { state: "failed", message: `Pairing code was not accepted: ${describeError(res)}` };
  }
  writeToken({
    base_url: baseUrl,
    token: res.data.token,
    device: res.data.device,
    paired_at: new Date().toISOString(),
  });
  return { state: "paired", message: `Paired with the machine as "${res.data.device?.name ?? DEVICE_NAME}".` };
}

async function waitForApproval(api: any, baseUrl: string, id: string, expiresIn: number): Promise<Outcome> {
  const deadline = Date.now() + (expiresIn + 5) * 1000;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    let res: any;
    try {
      res = await api.getAccessRequest(id);
    } catch {
      continue; // a dropped poll should not lose an approval; the deadline still applies
    }
    if (res.status !== 200) {
      return { state: "failed", message: `Access request was lost: ${describeError(res)}` };
    }
    if (res.data.status === "approved") return exchangeCode(api, baseUrl, res.data.code);
    if (res.data.status === "denied") return { state: "failed", message: "Access was denied on the machine." };
    if (res.data.status === "expired") break;
  }
  return { state: "failed", message: "Nobody tapped Allow in time. Call pair_machine again to retry." };
}

// ============================================================
// TOOLS
// ============================================================

const text = (message: string, isError = false) => ({
  content: [{ type: "text" as const, text: message }],
  ...(isError ? { isError: true } : {}),
});

const outcomeToResult = (outcome: Outcome) => text(outcome.message, outcome.state === "failed");

export function registerMachineAuthTools(server: McpServer, getApi: () => any, baseUrl: string) {
  server.tool(
    "get_machine_auth_status",
    "Check whether this MCP server is allowed to use the machine's API: whether the machine requires authorization and whether the stored token is valid. Use this rather than get_device_info to diagnose access, since get_device_info works without authorization.",
    {},
    async () => {
      const res = await getApi().validateToken();
      if (res.status === 404) return text(UNSUPPORTED);
      if (res.status === 401) {
        return text(pending ? "Waiting for someone to tap Allow on the machine." : PAIRING_REQUIRED);
      }
      if (res.status !== 200) return text(`Could not check authorization: ${describeError(res)}`, true);
      const { required, token_valid, device } = res.data;
      return text(JSON.stringify({ authorization_required: required, paired: token_valid, device }, null, 2));
    }
  );

  server.tool(
    "pair_machine",
    "Pair this MCP server with the machine. Without arguments it shows an Allow / Deny prompt on the machine's screen for 60 seconds, so tell the user to be at the machine first. Alternatively pass the one-time code from the machine's own 'Pair a device' screen. Only needed once, or again after all devices were signed out.",
    {
      code: z
        .string()
        .optional()
        .describe("One-time code from the machine's 'Pair a device' screen, e.g. 'ABCD-EFGH'. Omit to show a prompt on the machine instead."),
    },
    async ({ code }) => {
      const api = getApi();
      if (code) return outcomeToResult(await exchangeCode(api, baseUrl, code));

      if (!pending) {
        const status = await api.validateToken();
        if (status.status === 404) return text(UNSUPPORTED);
        if (status.status === 200 && status.data.token_valid) return text("Already paired with the machine.");

        const res = await api.requestAccess(DEVICE_NAME);
        if (res.status === 404) return text(UNSUPPORTED);
        if (res.status !== 202) return text(`Could not ask for access: ${describeError(res)}`, true);

        pending = waitForApproval(api, baseUrl, res.data.id, res.data.expires_in)
          .catch((err): Outcome => ({ state: "failed", message: `Pairing failed: ${err?.message ?? err}` }))
          .finally(() => { pending = undefined; });
      }

      const outcome = await Promise.race([pending, sleep(TOOL_WAIT_MS)]);
      return outcome
        ? outcomeToResult(outcome)
        : text(`Waiting for someone to tap Allow on the machine (shown as "${DEVICE_NAME}"). Once they have, call get_machine_auth_status to confirm.`);
    }
  );
}
