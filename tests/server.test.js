"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const os = require("node:os");
const { execFile } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { createServer, factoryParameters, queryCommand, queryAzure, queryOptions } = require("../server.js");
const subscriptionId = "11111111-1111-1111-1111-111111111111";
const factoryId = `/subscriptions/${subscriptionId}/resourceGroups/rg-test/providers/Microsoft.DataFactory/factories/adf-test`;
const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "valid-inventory.json"), "utf8"));

test("backend selector preserves PowerShell arguments and maps Python flags without a shell", () => {
  const params = { SubscriptionId: subscriptionId, ResourceGroupName: "Grupo (PE)", FactoryName: "adf-test",
    Source: "loganalytics", WorkspaceId: subscriptionId, CoverageFrom: "2024-01-01T00:00:00Z", LogTable: "AzureDiagnostics" };
  const powershell = queryCommand("history", params, "powershell");
  assert.equal(powershell.executable, "pwsh");
  assert.deepEqual(powershell.args.slice(0, 6), ["-NoProfile", "-NonInteractive", "-File",
    path.join(__dirname, "..", "Azure-PortalQuery.ps1"), "-Operation", "history"]);
  const python = queryCommand("history", params, "python", "C:\\Python with spaces\\python.exe");
  assert.equal(python.executable, "C:\\Python with spaces\\python.exe");
  assert.deepEqual(python.args, [path.join(__dirname, "..", "azure_portal_query.py"), "--operation", "history",
    "--subscription-id", subscriptionId, "--resource-group-name", "Grupo (PE)", "--factory-name", "adf-test",
    "--source", "loganalytics", "--workspace-id", subscriptionId, "--coverage-from", "2024-01-01T00:00:00Z",
    "--log-table", "AzureDiagnostics"]);
  assert.throws(() => queryCommand("subscriptions", {}, "invalid"), /ADF_BACKEND/);
  assert.throws(() => queryCommand("subscriptions", { Unexpected: "x" }, "python"), /no permitido/);
});

test("Azure query limits default to 20 minutes and 64 MiB and validate timeout configuration", async t => {
  const previous = process.env.ADF_QUERY_TIMEOUT_MINUTES;
  t.after(() => {
    if (previous === undefined) delete process.env.ADF_QUERY_TIMEOUT_MINUTES;
    else process.env.ADF_QUERY_TIMEOUT_MINUTES = previous;
  });
  delete process.env.ADF_QUERY_TIMEOUT_MINUTES;
  for (const [value, timeout] of [[undefined, 1200000], ["30", 1800000]]) {
    if (value !== undefined) process.env.ADF_QUERY_TIMEOUT_MINUTES = value;
    await queryAzure("subscriptions", {}, (_executable, _args, options, done) => {
      assert.equal(options.timeout, timeout);
      assert.equal(options.maxBuffer, 64 * 1024 * 1024);
      done(null, '{"subscriptions":[]}');
    });
  }
  for (const value of ["", "0", "-1", "1.5", "NaN", "Infinity", "35792"]) {
    assert.throws(() => queryOptions(value), /ADF_QUERY_TIMEOUT_MINUTES/);
  }
});

test("Azure query errors distinguish budgets, execution, invalid JSON and structured CLI failures", async () => {
  const cases = [
    [{ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true, signal: "SIGTERM" }, "{}", "ADF_QUERY_SIZE", /64 MiB/],
    [{ killed: true, signal: "SIGTERM" }, JSON.stringify(snapshot), "ADF_QUERY_TIMEOUT", /excedio .* minutos/],
    [{ code: "ENOENT" }, "", "ADF_QUERY_START", /No se pudo iniciar/],
    [{ code: 1 }, JSON.stringify(snapshot), "ADF_QUERY_EXECUTION", /Fallo la ejecucion/],
    [{ code: 1 }, "not JSON", "ADF_QUERY_EXECUTION", /Fallo la ejecucion/],
    [null, "not JSON", "ADF_QUERY_JSON", /JSON valido/],
    [null, "null", "ADF_QUERY_JSON", /objeto JSON/],
    [null, "[]", "ADF_QUERY_JSON", /objeto JSON/],
    [{ code: 1 }, '{"error":"Fallo Azure CLI. Revisar az login."}', "ADF_QUERY_FAILED", /Fallo Azure CLI/]
  ];
  for (const [failure, stdout, code, message] of cases) {
    await assert.rejects(queryAzure("inventory", {}, (_executable, _args, _options, done) => {
      done(failure, stdout, "DO_NOT_FORWARD_RAW_STDERR");
    }), error => {
      assert.equal(error.code, code);
      assert.match(error.message, message);
      assert.ok(!error.message.includes("DO_NOT_FORWARD"));
      return true;
    });
  }
});

test("Azure query accepts exactly 64 MiB but rejects one extra byte even with a valid JSON prefix", { timeout: 30000 }, async () => {
  const text = JSON.stringify(snapshot);
  const limit = 64 * 1024 * 1024;
  for (const size of [limit, limit + 1]) {
    const result = queryAzure("inventory", {}, (_executable, _args, options, done) =>
      execFile(process.execPath, ["-e",
        `process.stdout.write(${JSON.stringify(text)}); process.stdout.write(" ".repeat(${size - Buffer.byteLength(text)}));`
      ], options, done));
    if (size === limit) assert.deepEqual(await result, snapshot);
    else await assert.rejects(result, error => error.code === "ADF_QUERY_SIZE");
  }
});

test("Azure query classifies a real process timeout without returning partial JSON", async () => {
  await assert.rejects(queryAzure("inventory", {}, (_executable, _args, options, done) =>
    execFile(process.execPath, ["-e", 'process.stdout.write("{}"); setTimeout(() => {}, 10000);'],
      { ...options, timeout: 50 }, done)), error => error.code === "ADF_QUERY_TIMEOUT");
});
test("Azure query streams only allowlisted collection progress across stderr chunks", async () => {
  const updates = [];
  const result = await queryAzure("inventory", {}, (_executable, _args, _options, done) => {
    const stderr = new EventEmitter();
    queueMicrotask(() => {
      stderr.emit("data", Buffer.from("DO_NOT_FORWARD\nADF_PROGRESS:pipe"));
      stderr.emit("data", Buffer.from("lines:start\r\nADF_PROGRESS:pipelines:2758\nADF_PROGRESS:secret:1\n"));
      stderr.emit("data", Buffer.from("ADF_PROGRESS:datasets:-1\nADF_PROGRESS:datasets:0\n"));
      done(null, JSON.stringify(snapshot));
    });
    return { stderr };
  }, update => updates.push(update));
  assert.deepEqual(result, snapshot);
  assert.deepEqual(updates, [{ collection: "pipelines", count: null }, { collection: "pipelines", count: 2758 },
    { collection: "datasets", count: 0 }]);
});

async function inProcessPortal(query, inventoryDir = null) {
  const server = createServer(query, inventoryDir);
  const headers = { host: "127.0.0.1:8765", "x-adf-client": "portal" };
  const get = route => new Promise(resolve => {
    server.emit("request", { method: "GET", url: route, headers }, {
      socket: { localPort: 8765 },
      writeHead(status) { this.status = status; },
      end(body) { resolve({ status: this.status, data: JSON.parse(body) }); }
    });
  });
  headers["x-adf-token"] = (await get("/api/session")).data.token;
  return get;
}
test("inventory progress stays query-scoped, available while busy, and records completion and failure", async () => {
  let finish, started, fail = false, calls = 0;
  const get = await inProcessPortal((_operation, _params, onProgress) => {
    calls++;
    onProgress({ collection: "pipelines", count: null });
    onProgress({ collection: "pipelines", count: 2758 });
    onProgress({ collection: "datasets", count: null });
    started();
    return new Promise((resolve, reject) => {
      finish = () => fail ? reject(new Error("Extraction failed")) : resolve(snapshot);
    });
  });
  const id = "a".repeat(32), other = "b".repeat(32);
  assert.equal((await get("/api/progress")).status, 400);
  assert.equal((await get(`/api/progress?requestId=${id}`)).status, 404);
  assert.equal((await get(`/api/inventory?factoryId=${encodeURIComponent(factoryId)}&requestId=bad`)).status, 400);
  for (const failed of [false, true]) {
    fail = failed;
    const begun = new Promise(resolve => { started = resolve; });
    const request = get(`/api/inventory?factoryId=${encodeURIComponent(factoryId)}&requestId=${id}`);
    await begun;
    const active = await get(`/api/progress?requestId=${id}`);
    assert.equal(active.status, 200);
    assert.equal(active.data.phase, "collection");
    assert.equal(active.data.collection, "datasets");
    assert.deepEqual(active.data.counts, { pipelines: 2758 });
    assert.equal((await get(`/api/progress?requestId=${other}`)).status, 404);
    assert.equal((await get("/api/subscriptions")).status, 409);
    finish();
    assert.equal((await request).status, failed ? 502 : 200);
    assert.equal((await get(`/api/progress?requestId=${id}`)).data.phase, failed ? "failed" : "complete");
  }
  assert.equal(calls, 2);
});
test("progress endpoint requires the same portal authorization as inventory reads", async () => {
  const server = createServer(async () => snapshot, null);
  const request = headers => new Promise(resolve => {
    server.emit("request", { method: "GET", url: `/api/progress?requestId=${"a".repeat(32)}`, headers }, {
      socket: { localPort: 8765 }, writeHead(status) { this.status = status; },
      end() { resolve(this.status); }
    });
  });
  assert.equal(await request({ host: "127.0.0.1:8765", "x-adf-client": "portal" }), 403);
  assert.equal(await request({ host: "foreign.invalid", "x-adf-client": "portal" }), 403);
});

test("inventory backup saves a complete reusable JSON before success without duplicate Azure queries", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "adf-inventory-backup-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let queries = 0;
  const get = await inProcessPortal(async () => { queries++; return snapshot; }, path.join(directory, "saved"));
  const paths = new Set();
  for (let i = 0; i < 2; i++) {
    const response = await get(`/api/inventory?factoryId=${encodeURIComponent(factoryId)}`);
    assert.equal(response.status, 200);
    const saved = response.data.backupPath;
    paths.add(saved);
    assert.equal(path.dirname(saved), path.join(directory, "saved"));
    assert.match(path.basename(saved), /^adf-inventory-adf-test-.*\.json$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(saved, "utf8")), snapshot);
    assert.deepEqual(response.data.collections, snapshot.collections);
    assert.equal((await get(`/${path.basename(saved)}`)).status, 404);
  }
  assert.equal(queries, 2);
  assert.equal(paths.size, 2);
  assert.equal(fs.readdirSync(path.join(directory, "saved")).length, 2);
});

test("inventory backup rejects query and validation failures without saving partial data and releases busy state", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "adf-inventory-failure-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const failure of ["ADF_QUERY_TIMEOUT", "ADF_QUERY_SIZE", "ADF_QUERY_JSON", "ADF_QUERY_EXECUTION", "invalid"]) {
    let first = true;
    const get = await inProcessPortal(async () => {
      if (!first) return snapshot;
      first = false;
      if (failure === "invalid") return { schemaVersion: 1, collections: { pipelines: [{}] } };
      throw Object.assign(new Error(failure), { code: failure });
    }, path.join(directory, failure));
    const route = `/api/inventory?factoryId=${encodeURIComponent(factoryId)}`;
    assert.equal((await get(route)).status, 502);
    assert.equal(fs.existsSync(path.join(directory, failure)), false);
    const response = await get(route);
    assert.equal(response.status, 200);
    assert.ok(fs.existsSync(response.data.backupPath));
  }
});

test("inventory backup write failures are explicit, do not report success and allow retry", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "adf-backup-write-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const destination = path.join(directory, "not-a-directory");
  fs.writeFileSync(destination, "previous");
  const get = await inProcessPortal(async () => snapshot, destination);
  const route = `/api/inventory?factoryId=${encodeURIComponent(factoryId)}`;
  const failed = await get(route);
  assert.equal(failed.status, 502);
  assert.match(failed.data.error, /No se pudo guardar.*ADF_INVENTORY_DIR/);
  assert.equal(fs.readFileSync(destination, "utf8"), "previous");
  fs.unlinkSync(destination);
  assert.equal((await get(route)).status, 200);
  assert.throws(() => createServer(async () => snapshot, "relative-folder"), /ruta absoluta/);
});

async function fixture(t, query) {
  const server = createServer(query);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { "X-Adf-Client": "portal" };
  const session = await fetch(`${base}/api/session`, { headers });
  headers["X-Adf-Token"] = (await session.json()).token;
  return { base, headers, get: route => fetch(`${base}${route}`, { headers }) };
}
test("subscription -> factory -> full inventory uses validated parameters without exposing arbitrary CLI", async t => {
  const calls = [];
  const { get } = await fixture(t, async (operation, params) => {
    calls.push({ operation, params });
    if (operation === "subscriptions") return { subscriptions: [{ id: subscriptionId, name: "Subscription" }] };
    if (operation === "factories") return { factories: [{ id: factoryId, name: "adf-test" }] };
    return snapshot;
  });
  assert.equal((await (await get("/api/subscriptions")).json()).subscriptions[0].id, subscriptionId);
  assert.equal((await (await get(`/api/factories?subscriptionId=${subscriptionId}`)).json()).factories[0].id, factoryId);
  assert.deepEqual(await (await get(`/api/inventory?factoryId=${encodeURIComponent(factoryId)}`)).json(), snapshot);
  assert.deepEqual(calls, [
    { operation: "subscriptions", params: {} },
    { operation: "factories", params: { SubscriptionId: subscriptionId } },
    { operation: "inventory", params: { SubscriptionId: subscriptionId, ResourceGroupName: "rg-test", FactoryName: "adf-test" } }
  ]);
});
test("rejects foreign origins, forged host, missing token, unsafe IDs, methods and non-allowlisted files", async t => {
  let calls = 0;
  const { base, headers, get } = await fixture(t, async () => { calls++; return {}; });
  for (const route of ["/api/subscriptions", "/api/session"]) {
    assert.equal((await fetch(`${base}${route}`)).status, 403);
    assert.equal((await fetch(`${base}${route}`, { headers: { ...headers, Origin: "https://example.invalid" } })).status, 403);
  }
  const forgedStatus = await new Promise((resolve, reject) => {
    http.get(`${base}/api/subscriptions`, { headers: { ...headers, Host: "example.invalid" } }, response => {
      response.resume(); resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(forgedStatus, 403);
  assert.equal((await fetch(`${base}/api/subscriptions`, { headers: { ...headers, "X-Adf-Token": "é".repeat(64) } })).status, 403);
  assert.equal((await fetch(`${base}/api/subscriptions`, { method: "POST", headers })).status, 405);
  assert.equal((await get("/api/factories?subscriptionId=x%3BRemove-Item")).status, 400);
  assert.equal((await get("/api/inventory?factoryId=https%3A%2F%2Fexample.invalid")).status, 400);
  assert.equal((await get("/Export-AdfInventory.ps1")).status, 404);
  assert.equal((await get("/server.js")).status, 404);
  assert.equal(calls, 0);
});
test("Azure failures and invalid inventory do not return success-shaped partial data", async t => {
  const { get } = await fixture(t, async operation => {
    if (operation === "inventory") return { schemaVersion: 1, collections: { pipelines: [{ name: "Broken" }] } };
    throw new Error("Revisar az login y permisos Reader.");
  });
  const response = await get("/api/subscriptions");
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /az login/);
  const inventory = await get(`/api/inventory?factoryId=${encodeURIComponent(factoryId)}`);
  assert.equal(inventory.status, 502);
  assert.match((await inventory.json()).error, /Objeto invalido/);
});
test("one query at a time; releases busy state when a query finishes", async t => {
  let finish;
  const { get } = await fixture(t, () => new Promise(resolve => { finish = resolve; }));
  const first = get("/api/subscriptions");
  while (!finish) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await get("/api/subscriptions")).status, 409);
  finish({ subscriptions: [] });
  assert.equal((await first).status, 200);
});
test("only explicit portal assets are served; scoped factory IDs preserve group names", async t => {
  const { get } = await fixture(t, async () => { throw new Error("Unexpected Azure call"); });
  const response = await get("/");
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Seleccionar Azure Data Factory/);
  const metricsPage = await get("/metrics.html");
  assert.equal(metricsPage.status, 200);
  assert.match(await metricsPage.text(), /Metricas de objetos/);
  assert.equal((await get("/metrics.js")).status, 200);
  assert.equal((await get("/inventory-session.js")).status, 200);
  assert.equal(factoryParameters(factoryId.replace("rg-test", "Grupo (PE)")).ResourceGroupName, "Grupo (PE)");
  assert.throws(() => factoryParameters(factoryId + "/pipelines"), /invalido/);
  assert.throws(() => factoryParameters(factoryId.replace("rg-test", "rg-test;echo")), /invalido/);
});
test("history validates scope/source, summarizes runs and does not expose run IDs or parameters", async t => {
  const to = new Date().toISOString(), from = new Date(Date.now() - 45 * 86400000).toISOString();
  let wrongFactory = false;
  const { get } = await fixture(t, async (operation, params) => {
    assert.equal(operation, "history");
    return { factoryId: wrongFactory ? factoryId + "-other" : factoryId, source: params.Source, from, to,
      complete: params.Source === "api", runs: [{ pipelineName: "A", runId: "SECRET_RUN_ID", runStart: from, lastUpdated: from,
        status: "Failed", parameters: { password: "DO_NOT_EXPORT" } }] };
  });
  const route = `/api/history?factoryId=${encodeURIComponent(factoryId)}`;
  const response = await get(route);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(!text.includes("DO_NOT_EXPORT") && !text.includes("SECRET_RUN_ID"));
  assert.equal(JSON.parse(text).pipelines[0].lastStatus, "Failed");
  assert.equal((await get(route + "&source=databricks")).status, 400);
  assert.equal((await get(route + "&source=loganalytics&workspaceId=unsafe")).status, 400);
  const logs = await get(route + `&source=loganalytics&workspaceId=${subscriptionId}&from=${encodeURIComponent(from)}&table=ADFPipelineRun`);
  assert.equal(logs.status, 200);
  assert.equal((await logs.json()).complete, false);
  assert.equal((await get(route + `&source=loganalytics&workspaceId=${subscriptionId}&from=${encodeURIComponent(from)}&table=ADFPipelineRun%3Bprint`)).status, 400);
  wrongFactory = true;
  assert.equal((await get(route)).status, 502);
  assert.equal((await get("/Pipeline-History.ps1")).status, 404);
  assert.equal((await get("/history.js")).status, 200);
});
