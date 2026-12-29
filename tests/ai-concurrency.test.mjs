import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { DaynoteClient, dispatch, createFileOutbox } from "../public/daynote-ai.mjs";

const config = { version: 1, projectId: "demo-daynote-ein6xs", emulator: true, ownerUid: "owner", agentUid: "agent", apiKey: "demo", refreshToken: "original" };

async function sandbox(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "daynote-concurrent-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "credentials.json");
  await fs.writeFile(file, JSON.stringify(config), {mode: 0o600});
  return { dir, file };
}

test("temporary token errors preserve drafts, expired or mismatched credentials do not grant access", async t => {
  const {dir} = await sandbox(t);
  const now = () => Date.parse("2026-12-29T01:00:00Z");
  const outbox = await createFileOutbox(config, path.join(dir, "pending"), {now});
  for (const [status, data, code, queued] of [
    [429, {}, "AUTH_RATE_LIMITED", true],
    [400, {error:{message:"TOO_MANY_ATTEMPTS_TRY_LATER"}}, "AUTH_RATE_LIMITED", true],
    [503, {}, "UNAVAILABLE", true],
    [400, {error:{message:"TOKEN_EXPIRED"}}, "UNAUTHENTICATED", false],
    [200, {id_token:"wrong", user_id:"stranger"}, "UNAUTHENTICATED", false],
  ]) {
    const client = new DaynoteClient(config, {now, fetch: async () => Response.json(data, {status})});
    client.onMutationError = (...a) => outbox.capture(...a);
    const args = {calendarId:"work", text:"test", requestId: "request-" + code + "-" + status};
    await assert.rejects(dispatch(client,"createTask",args), e =>
      e.code === code && !!e.queued === queued &&
      (code !== "AUTH_RATE_LIMITED" || e.retryAt === "2026-12-29T01:05:00.000Z"));
  }
  assert.equal((await fs.readdir(path.join(dir, "pending"))).length, 3);
});

test("a refresh rejected during a peer's rotation reads the same connection again only once", async () => {
  let token = "old", calls = 0;
  const client = new DaynoteClient(config, {
    beforeRefresh: async () => token,
    fetch: async (url, options) => {
      if (!url.includes("/token?")) return Response.json({fields:{}});
      calls++;
      if (new URLSearchParams(options.body).get("refresh_token") === "old") {
        token = "new";
        return Response.json({error:{message:"INVALID_REFRESH_TOKEN"}}, {status:400});
      }
      return Response.json({user_id:"agent", id_token:"ok"});
    }
  });
  await Promise.all([client.status(), client.status()]);
  assert.equal(calls, 2);
});

test("parallel CLI calls share rotated credentials without losing a request", {timeout: 20000}, async (t) => {
  const { file, dir } = await sandbox(t);
  // All clients started with the same credential. No network or real secrets.
  const mock = path.join(dir, "transport.mjs");
  await fs.writeFile(mock, `
    globalThis.fetch = async (url, options) => {
      if (url.includes("/token?")) {
        await new Promise(resolve => setTimeout(resolve, 180));
        return Response.json({ user_id:"agent", id_token:"fake", refresh_token:"next-" + process.pid });
      }
      if (!url.endsWith("/aiConnections/agent")) throw Error("unexpected call");
      return Response.json({fields:{}});
    };
  `);
  const results = await Promise.all(Array.from({length: 6}, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", mock, "public/daynote-ai.mjs", "call"],
      {env: {...process.env, DAYNOTE_AI_CONFIG: file}});
    let out = "", err = "";
    child.stdout.on("data", chunk => out += chunk);
    child.stderr.on("data", chunk => err += chunk);
    child.on("error", reject);
    child.on("close", code => resolve(code === 0 ? JSON.parse(out).serverVerified : JSON.parse(err).error));
    child.stdin.end(JSON.stringify({operation:"status"}));
  })));
  assert.deepEqual(results, Array(6).fill(true));
  const after = JSON.parse(await fs.readFile(file, "utf8"));
  assert.match(after.refreshToken, /^next-/);
  assert.deepEqual({...after, refreshToken:"original"}, config);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual((await fs.readdir(dir)).sort(), ["credentials.json","pending","transport.mjs"]);
});
