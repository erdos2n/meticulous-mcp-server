// Drives the built stdio server against a fake machine that implements the
// /auth endpoints from the Meticulous API docs (v0.20.0). Run `npm run build` first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const TOKEN = "device-token-secret";
const CODE = "ABCD-EFGH";

async function setup(t, { authSupported = true, required = true, answer = "approved" } = {}) {
  const machine = { required, validToken: TOKEN, answer, prompts: 0, requestName: undefined };
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const path = req.url.split("?")[0];
    const tokenValid = req.headers.authorization === `Bearer ${machine.validToken}`;
    const unauthorized = () => send(401, { error: "Unauthorized", data: { code: "UNAUTHORIZED" } });

    if (path === "/api/v1/machine") return send(200, { name: "FakeMachine" });
    if (path.startsWith("/api/v1/auth/") && !authSupported) return send(404, { error: "not found" });
    if (path === "/api/v1/auth/validate") {
      if (machine.required && !tokenValid) return unauthorized();
      return send(200, {
        required: machine.required, local: false, token_valid: tokenValid,
        device: tokenValid ? { id: "dev_01", name: "test" } : null,
      });
    }
    if (path === "/api/v1/auth/request") {
      machine.prompts++;
      machine.requestName = JSON.parse(body).name;
      return send(202, { id: "req_1", expires_in: 60 });
    }
    if (path === "/api/v1/auth/request/req_1") {
      return send(200, machine.answer === "approved"
        ? { status: "approved", code: CODE, expires_in: 600 }
        : { status: machine.answer });
    }
    if (path === "/api/v1/auth/token") {
      if (JSON.parse(body).code !== CODE) return send(401, { error: "Invalid code", data: { code: "INVALID_CODE" } });
      return send(200, { token: TOKEN, device: { id: "dev_01", name: "test" } });
    }
    if (machine.required && !tokenValid) return unauthorized();
    if (path === "/api/v1/profile/list") return send(200, [{ id: "p1", name: "Fake profile" }]);
    send(404, { error: "not found" });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());

  const home = mkdtempSync(join(tmpdir(), "meticulous-mcp-"));
  const start = async (host = "127.0.0.1") => {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: { ...process.env, HOME: home, METICULOUS_IP: `${host}:${http.address().port}` },
      stderr: "ignore",
    }));
    t.after(() => client.close());
    return async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content[0].text;
      assert.ok(!text.includes(TOKEN), `${name} leaked the token`);
      return { text, isError: result.isError ?? false };
    };
  };
  return { machine, start, call: await start(), tokenPath: join(home, ".meticulous-mcp", "machine-token.json") };
}

test("unpaired calls explain how to pair, and get_device_info still works", async (t) => {
  const { call } = await setup(t);
  const blocked = await call("list_profiles");
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /pair_machine/);
  assert.match((await call("update_profile", { profile_id: "p1", updates: {} })).text, /pair_machine/);
  assert.match((await call("get_device_info")).text, /FakeMachine/);
  assert.match((await call("get_machine_auth_status")).text, /not paired/);
});

test("pairing by prompt stores a private token that survives a restart", async (t) => {
  const { machine, call, start, tokenPath } = await setup(t);
  assert.match((await call("pair_machine")).text, /^Paired/);
  assert.match(machine.requestName, /Meticulous MCP/);
  assert.equal(JSON.parse(readFileSync(tokenPath, "utf-8")).token, TOKEN);
  assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
  assert.match((await call("list_profiles")).text, /Fake profile/);

  const restarted = await start();
  assert.match((await restarted("list_profiles")).text, /Fake profile/);
  assert.match((await restarted("pair_machine")).text, /Already paired/);
  assert.equal(machine.prompts, 1);
});

test("a slow approval returns early and finishes in the background", async (t) => {
  const { machine, call } = await setup(t, { answer: "pending" });
  assert.match((await call("pair_machine")).text, /Waiting for someone/);
  machine.answer = "approved";
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.match((await call("get_machine_auth_status")).text, /"paired": true/);
  assert.equal(machine.prompts, 1);
});

test("pairing by code", async (t) => {
  const { call, tokenPath } = await setup(t);
  const bad = await call("pair_machine", { code: "NOPE-NOPE" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /INVALID_CODE/);
  assert.equal(existsSync(tokenPath), false);
  assert.match((await call("pair_machine", { code: CODE })).text, /^Paired/);
});

test("denied and expired prompts store nothing", async (t) => {
  const { machine, call, tokenPath } = await setup(t, { answer: "denied" });
  assert.match((await call("pair_machine")).text, /denied/);
  machine.answer = "expired";
  assert.match((await call("pair_machine")).text, /in time/);
  assert.equal(existsSync(tokenPath), false);
});

test("a revoked token asks for pairing again and can be replaced", async (t) => {
  const { machine, call } = await setup(t);
  await call("pair_machine");
  machine.validToken = "rotated";
  assert.match((await call("list_profiles")).text, /pair_machine/);
  machine.validToken = TOKEN;
  assert.match((await call("pair_machine", { code: CODE })).text, /^Paired/);
  assert.match((await call("list_profiles")).text, /Fake profile/);
});

test("the token is not sent to a different address", async (t) => {
  const { call, start } = await setup(t);
  await call("pair_machine");
  const other = await start("localhost");
  assert.match((await other("list_profiles")).text, /pair_machine/);
});

test("pairing works ahead of time, while authorization is still off", async (t) => {
  const { machine, call } = await setup(t, { required: false });
  assert.match((await call("list_profiles")).text, /Fake profile/);
  assert.match((await call("pair_machine")).text, /^Paired/);
  machine.required = true;
  assert.match((await call("list_profiles")).text, /Fake profile/);
});

test("firmware without authorization keeps working", async (t) => {
  const { call } = await setup(t, { authSupported: false, required: false });
  assert.match((await call("list_profiles")).text, /Fake profile/);
  assert.match((await call("get_machine_auth_status")).text, /does not have device authorization/);
  assert.match((await call("pair_machine")).text, /nothing to pair/);
});
