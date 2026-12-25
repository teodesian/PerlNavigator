// node --test out/test/
//
// Runs the server over stdio, with a perl on PATH that logs each time it is
// started, and counts the checks that an edit causes.
import { test } from "node:test";
import * as assert from "assert";
import { spawn, spawnSync, ChildProcess } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Client {
    private server: ChildProcess;
    private buffer = Buffer.alloc(0);
    private nextId = 1;
    private waiting: Map<number, (result: any) => void> = new Map();
    publishes = 0;

    constructor(cwd: string, path: string) {
        this.server = spawn(process.execPath, [join(__dirname, "..", "server.js"), "--stdio"], { cwd, env: { ...process.env, PATH: path }, stdio: ["pipe", "pipe", "ignore"] });
        this.server.stdout!.on("data", (data: Buffer) => {
            this.buffer = Buffer.concat([this.buffer, data]);
            while (true) {
                const head = this.buffer.indexOf("\r\n\r\n");
                if (head < 0) return;
                const length = Number(/Content-Length: (\d+)/i.exec(this.buffer.subarray(0, head).toString())![1]);
                if (this.buffer.length < head + 4 + length) return;
                const message = JSON.parse(this.buffer.subarray(head + 4, head + 4 + length).toString());
                this.buffer = this.buffer.subarray(head + 4 + length);
                if (message.id !== undefined && message.method) this.send({ id: message.id, result: null });
                else if (message.id !== undefined) this.waiting.get(message.id)?.(message.result);
                else if (message.method === "textDocument/publishDiagnostics") this.publishes++;
            }
        });
    }

    send(message: object) {
        const body = JSON.stringify({ jsonrpc: "2.0", ...message });
        this.server.stdin!.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    }

    request(method: string, params: any): Promise<any> {
        const id = this.nextId++;
        this.send({ id, method, params });
        return new Promise((resolve) => this.waiting.set(id, resolve));
    }

    notify(method: string, params: any) {
        this.send({ method, params });
    }

    async close() {
        await this.request("shutdown", null);
        this.notify("exit", null);
        await sleep(200);
        this.server.kill();
    }
}

test("an edit sent as the whole document, then saved, is checked once and at once", async () => {
    const top = mkdtempSync(join(tmpdir(), "navigator-test-"));
    const root = join(top, "dist");
    mkdirSync(join(root, "lib"), { recursive: true });
    writeFileSync(join(root, ".git"), "gitdir: /bogus\n");
    const file = join(root, "lib", "Thing.pm");
    const uri = "file://" + file;

    // A perl that logs its arguments, then runs the real one.
    const realPerl = spawnSync("perl", ["-e", "print $^X"]).stdout.toString();
    const bin = join(top, "bin");
    const log = join(top, "perl.log");
    mkdirSync(bin);
    writeFileSync(join(bin, "perl"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${realPerl}' "$@"\n`);
    chmodSync(join(bin, "perl"), 0o755);
    const compiles = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("-c ")).length : 0);

    const client = new Client(root, bin + ":" + process.env.PATH);
    try {
        await client.request("initialize", { processId: process.pid, rootUri: "file://" + root, capabilities: {} });
        client.notify("initialized", {});

        writeFileSync(file, "package Thing;\n1;\n");
        client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "perl", version: 1, text: "package Thing;\n1;\n" } });
        for (let i = 0; i < 100 && compiles() < 1; i++) await sleep(50);
        await sleep(1500);
        assert.equal(compiles(), 1, "opening a document checks it once");

        const text = "package Thing;\nmy $x = 1;\n1;\n";
        writeFileSync(file, text);
        const sent = Date.now();
        client.notify("textDocument/didChange", { textDocument: { uri, version: 2 }, contentChanges: [{ text }] });
        client.notify("textDocument/didSave", { textDocument: { uri } });
        for (let i = 0; i < 100 && compiles() < 2; i++) await sleep(20);
        assert.ok(Date.now() - sent < 900, "a change of the whole document is checked without the wait meant for typing");
        await sleep(2000);
        assert.equal(compiles(), 2, "the save of the version that the change already checked is not checked again");

        client.notify("textDocument/didChange", { textDocument: { uri, version: 3 }, contentChanges: [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } }, text: "#" }] });
        await sleep(500);
        assert.equal(compiles(), 2, "a keystroke is not checked at once");
        await sleep(1500);
        assert.equal(compiles(), 3, "a keystroke is checked once typing stops for a second");
    } finally {
        await client.close();
        rmSync(top, { recursive: true });
    }
});
