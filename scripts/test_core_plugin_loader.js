#!/usr/bin/env node
"use strict";

const assert = require("assert");
const child_process = require("child_process");
const fs = require("fs");
const http = require("http");
const Module = require("module");
const os = require("os");
const path = require("path");

// Stub electron before requiring core/pluginLoader.js
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "electron") {
        return {
            app: { getVersion: () => "1.0.0", isReady: () => false },
            ipcMain: { handle: () => {}, on: () => {} },
            BrowserWindow: { getAllWindows: () => [] },
            clipboard: { writeText: () => {} },
            shell: { openExternal: () => {}, showItemInFolder: () => {}, openPath: () => Promise.resolve("") },
        };
    }
    return origLoad.apply(this, arguments);
};

const loader = require(path.join(__dirname, "..", "core", "pluginLoader.js"));

async function runTests() {
    let passed = 0;

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cache-"));
    const plugins = path.join(home, ".gemini", "config", "plugins");
    const widget = path.join(plugins, "sample", "runtime", "ui-widget.js");
    const homedir = os.homedir;
    const dateNow = Date.now;
    const readDir = fs.readdirSync;
    try {
        let now = 10000;
        let scans = 0;
        os.homedir = () => home;
        Date.now = () => now;
        fs.readdirSync = function (dir, ...args) {
            if (dir === plugins) scans++;
            return readDir.call(fs, dir, ...args);
        };
        fs.mkdirSync(path.dirname(widget), { recursive: true });
        fs.writeFileSync(widget, "first");
        const code = () => loader.getActiveUiPlugins()[0].uiScripts[0].code;
        assert.strictEqual(code(), "first");
        assert.strictEqual(code(), "first");
        assert.strictEqual(scans, 1, "repeated lookups should reuse the scan");
        fs.writeFileSync(widget, "edited");
        now += 2000;
        assert.strictEqual(code(), "edited", "TTL must pick up nested script edits");
        fs.renameSync(path.join(plugins, "sample"), path.join(plugins, "renamed"));
        fs.utimesSync(plugins, 12345, 12345);
        assert.strictEqual(loader.getActiveUiPlugins()[0].dirName, "renamed", "root changes invalidate immediately");
    } finally {
        fs.readdirSync = readDir;
        Date.now = dateNow;
        os.homedir = homedir;
        fs.rmSync(home, { recursive: true, force: true });
    }
    passed++;

    const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-worker-"));
    fs.mkdirSync(path.join(workerDir, "scripts"));
    fs.writeFileSync(path.join(workerDir, "scripts", "memory_core.py"), "");
    const workers = [];
    const spawn = child_process.spawn;
    try {
        const { EventEmitter } = require("events");
        child_process.spawn = (_bin, _args, opts) => {
            const child = new EventEmitter();
            child.stdin = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stdin.write = line => { child.requestId = JSON.parse(line).id; };
            workers.push({ child, opts });
            return child;
        };
        const first = loader.runMemoryCoreRpc(workerDir, "status", {});
        workers[0].child.emit("error", new Error("worker exited"));
        assert.strictEqual((await first).ok, false);
        const second = loader.runMemoryCoreRpc(workerDir, "status", {});
        const replacement = workers[1].child;
        workers[0].child.emit("close");
        replacement.stdout.emit("data", Buffer.from(JSON.stringify({ _req_id: replacement.requestId, ok: true }) + "\n"));
        assert.deepStrictEqual(await second, { ok: true });
        assert.deepStrictEqual(workers[1].opts.stdio, ["pipe", "pipe", "ignore"]);
        const third = loader.runMemoryCoreRpc(workerDir, "status", {});
        replacement.stdin.emit("error", new Error("broken stdin"));
        assert.strictEqual((await third).ok, false);
    } finally {
        child_process.spawn = spawn;
        fs.rmSync(workerDir, { recursive: true, force: true });
    }
    passed++;

    const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-vault-"));
    const cwd = process.cwd();
    try {
        process.chdir(vaultDir);
        fs.mkdirSync("~other");
        assert.strictEqual(loader.scanKbVault("~other").rootPath, path.join(vaultDir, "~other"));
    } finally {
        process.chdir(cwd);
        fs.rmSync(vaultDir, { recursive: true, force: true });
    }
    passed++;

    // Test 1 (C2): launchTerminalAtDir must not interpolate directory path into PS double-quoted string
    {
        assert.strictEqual(typeof loader.launchTerminalAtDir, "function", "launchTerminalAtDir should be exported");
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-c2-"));
        const trickyDir = path.join(tmpDir, "dir$(calc)");
        fs.mkdirSync(trickyDir, { recursive: true });

        const spawned = [];
        const origSpawn = child_process.spawn;
        child_process.spawn = (bin, args, opts) => {
            spawned.push({ bin, args, opts });
            return { unref() {} };
        };
        try {
            if (process.platform === "win32") {
                const res = loader.launchTerminalAtDir(trickyDir, {});
                assert.strictEqual(res.ok, true);
                assert.strictEqual(spawned.length, 1);
                const cmdArg = spawned[0].args.join(" ");
                // Must NOT contain double-quoted Set-Location with raw interpolated path
                assert.ok(
                    !cmdArg.includes(`"Set-Location -LiteralPath '`),
                    `Fallback PowerShell branch must not use double-quoted interpolation: ${cmdArg}`
                );
                assert.ok(
                    cmdArg.includes("-EncodedCommand"),
                    `Fallback PowerShell branch should use -EncodedCommand: ${cmdArg}`
                );
            }
        } finally {
            child_process.spawn = origSpawn;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        passed++;
        console.log("  [PASS] C2: launchTerminalAtDir uses -EncodedCommand without PS double-quote interpolation");
    }

    // Test 2 (C3): ensureSysBridgeStarted cold start must include unifiedContextMenu: true
    {
        assert.strictEqual(typeof loader.ensureSysBridgeStarted, "function", "ensureSysBridgeStarted should be exported");
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-c3-"));
        try {
            const info = await loader.ensureSysBridgeStarted(tmpDir);
            const post = (route, body) =>
                new Promise((resolve, reject) => {
                    const u = new URL(info.url + route);
                    const payload = JSON.stringify(body);
                    const req = http.request(
                        {
                            hostname: u.hostname,
                            port: u.port,
                            path: u.pathname,
                            method: "POST",
                            headers: {
                                "content-type": "application/json",
                                "content-length": Buffer.byteLength(payload),
                                "x-agy-sys-token": info.token,
                            },
                        },
                        (res) => {
                            const chunks = [];
                            res.on("data", (c) => chunks.push(c));
                            res.on("end", () => {
                                try {
                                    assert.strictEqual(res.statusCode, 200);
                                    resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                                } catch (e) {
                                    reject(e);
                                }
                            });
                        }
                    );
                    req.on("error", reject);
                    req.end(payload);
                });
            assert.deepStrictEqual(await post("/sys/config/get", {}), { ok: true, config: null });
            await post("/sys/config/save", { config: { customActions: [], prefs: { showPathPreview: true } } });
            const saved = await post("/sys/config/get", {});
            assert.deepStrictEqual(saved.config.customActions, []);
            assert.strictEqual(saved.config.prefs.showPathPreview, true);
            assert.ok(info && info.url, "ensureSysBridgeStarted should resolve bridge info");
            assert.strictEqual(
                info.unifiedContextMenu,
                true,
                "Cold-start ensureSysBridgeStarted must set unifiedContextMenu: true"
            );
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        passed++;
        console.log("  [PASS] C3: ensureSysBridgeStarted returns unifiedContextMenu: true on cold start");
    }

    // Test 3 (C4): writeFileAtomic must not unlink existing target before rename succeeds
    {
        assert.strictEqual(typeof loader.writeFileAtomic, "function", "writeFileAtomic should be exported");
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-c4-"));
        const dst = path.join(tmpDir, "data.json");
        fs.writeFileSync(dst, '{"important":true}', "utf8");

        const origRename = fs.renameSync;
        fs.renameSync = () => {
            const err = new Error("Simulated EPERM");
            err.code = "EPERM";
            throw err;
        };
        try {
            const ok = loader.writeFileAtomic(dst, '{"updated":true}');
            assert.strictEqual(ok, false, "writeFileAtomic should return false on rename failure");
            assert.strictEqual(
                fs.readFileSync(dst, "utf8"),
                '{"important":true}',
                "Original file must remain intact when atomic rename fails"
            );
            const leftovers = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"));
            assert.strictEqual(leftovers.length, 0, "Temp file should be cleaned up after failure");
        } finally {
            fs.renameSync = origRename;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        passed++;
        console.log("  [PASS] C4: writeFileAtomic preserves original file and cleans tmp on failure");
    }

    // Test 4 (Security): sendMemoryJson must not reflect arbitrary untrusted Origin
    {
        assert.strictEqual(typeof loader.sendMemoryJson, "function", "sendMemoryJson should be exported");
        let capturedHeaders = null;
        const fakeRes = {
            writeHead(_code, headers) {
                capturedHeaders = headers;
            },
            end() {},
        };
        loader.sendMemoryJson(fakeRes, 200, { ok: true }, "https://evil.example");
        assert.strictEqual(
            capturedHeaders["Access-Control-Allow-Origin"],
            undefined,
            "sendMemoryJson must not reflect untrusted Origin"
        );
        passed++;
        console.log("  [PASS] Security: sendMemoryJson rejects untrusted Origin reflection");
    }

    const stream = { cascadeId: "session", executionId: "turn", model: "model", ts: "2026-01-01" };
    const batch = (tps, outputTokens) => ({ events: [{ ...stream, tps, outputTokens }] });
    const started = loader.mergeUsageHistory(null, batch(null, 1));
    const measured = loader.mergeUsageHistory(started, batch(25, 5));
    const refreshed = loader.mergeUsageHistory(measured, batch(30, 8));
    const incomplete = loader.mergeUsageHistory(refreshed, batch(null, 9));
    const updated = loader.mergeUsageHistory(incomplete, batch(35, 10));
    assert.strictEqual(updated.byModel.model.tpsSum, 25);
    assert.strictEqual(updated.byModel.model.tpsSamples, 1);
    assert.strictEqual(updated.byModel.model.avgTps, 25);
    passed++;

    const root = path.parse(__dirname).root;
    assert.deepStrictEqual(loader.resolveSafeKbPath(root, "notes/one"), {
        fullPath: path.join(root, "notes", "one.md"), relPath: "notes/one.md",
    });
    assert.strictEqual(loader.resolveSafeKbPath(__dirname, "../outside.md"), null);
    passed++;

    console.log(`\nALL ${passed} core/pluginLoader.js tests passed.`);
    process.exit(0);
}

runTests().catch((err) => {
    console.error("FAIL:", err && err.stack ? err.stack : err);
    process.exit(1);
});
