// A long-lived perl process that runs Perl::Critic, so that a check does not
// pay to start perl and load every policy, and so that a policy which keeps
// what it read of a distribution in memory keeps it between checks.
//
// The protocol is the one that criticWrapper.pl documents under run_worker:
// a line of JSON then the source for each request, and a line of JSON for
// each reply.

import { spawn, ChildProcess } from "child_process";

export interface CriticTier {
    output: string; // Violations in the format that criticWrapper.pl prints
    policies: string[]; // Short names of the policies that ran in this tier
    final: boolean;
}

export interface CriticWorkerOptions {
    command: string;
    args: string[];
    cwd?: string;
    env: { [key: string]: string | undefined };
    timeout: number; // ms for one request, from the time it is sent to the worker
    log: (message: string) => void;
}

// done: every tier arrived.  cancelled: the signal fired first.  timeout: the
// worker took longer than the timeout, and was killed.  failed: the worker
// could not run the request; the caller should run the check another way.
export type CriticOutcome = "done" | "cancelled" | "timeout" | "failed";

interface Request {
    id: number;
    file: string;
    source: Buffer;
    budgetMs: number;
    onTier: (tier: CriticTier) => void;
    finish: (outcome: CriticOutcome) => void;
}

// A worker that failed this many times in a row is not started again.
const MAX_FAILURES = 3;

export class CriticWorker {
    private child?: ChildProcess;
    private ready = false;
    private buffer = "";
    private queue: Request[] = [];
    private current?: Request;
    private timer?: NodeJS.Timeout;
    private failures = 0;
    private nextId = 1;
    broken = false;

    constructor(private options: CriticWorkerOptions) {}

    critique(file: string, code: string, budgetMs: number, onTier: (tier: CriticTier) => void, signal?: AbortSignal): Promise<CriticOutcome> {
        if (this.broken) return Promise.resolve("failed");
        if (signal?.aborted) return Promise.resolve("cancelled");
        return new Promise((resolve) => {
            const request: Request = {
                id: this.nextId++,
                file,
                source: Buffer.from(code, "utf8"),
                budgetMs,
                onTier,
                finish: (outcome) => {
                    signal?.removeEventListener("abort", onAbort);
                    resolve(outcome);
                },
            };
            const onAbort = () => this.cancel(request);
            signal?.addEventListener("abort", onAbort);
            this.queue.push(request);
            this.pump();
        });
    }

    dispose(): void {
        this.broken = true;
        this.stop();
        this.endCurrent("cancelled");
        for (const request of this.queue.splice(0)) request.finish("cancelled");
    }

    private cancel(request: Request): void {
        const queued = this.queue.indexOf(request);
        if (queued >= 0) {
            this.queue.splice(queued, 1);
            request.finish("cancelled");
        } else if (this.current === request) {
            // The worker stops at the next policy and replies "cancelled".
            this.child?.stdin?.write(JSON.stringify({ type: "cancel", id: request.id }) + "\n");
        }
    }

    private pump(): void {
        if (this.current || this.queue.length == 0) return;
        if (!this.child) {
            this.start();
            return;
        }
        if (!this.ready) return;
        const request = this.queue.shift()!;
        this.current = request;
        const header = { type: "critique", id: request.id, file: request.file, bytes: request.source.length, budget_ms: request.budgetMs };
        this.child.stdin?.write(JSON.stringify(header) + "\n");
        this.child.stdin?.write(request.source);
        this.timer = setTimeout(() => {
            this.options.log(`Perl::Critic worker took more than ${this.options.timeout} ms on ${request.file}; stopping it`);
            this.endCurrent("timeout");
            this.stop();
            this.pump();
        }, this.options.timeout);
    }

    private start(): void {
        const { command, args, cwd, env } = this.options;
        this.options.log("Starting Perl::Critic worker: " + command + " " + args.join(" ") + (cwd ? " in " + cwd : ""));
        let child: ChildProcess;
        try {
            // Its own process group, so that stop() also ends the child that
            // runs the current check.
            child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
        } catch (error: any) {
            this.fail("could not start: " + error);
            return;
        }
        this.child = child;
        this.ready = false;
        this.buffer = "";
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (data: string) => {
            if (this.child !== child) return;
            this.buffer += data;
            let newline: number;
            while ((newline = this.buffer.indexOf("\n")) >= 0) {
                const line = this.buffer.slice(0, newline);
                this.buffer = this.buffer.slice(newline + 1);
                this.onReply(line);
            }
        });
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (data: string) => this.options.log("Perl::Critic worker: " + data.trimEnd()));
        child.stdin?.on("error", (error) => this.options.log("Perl::Critic worker stdin: " + error));
        child.on("error", (error) => {
            if (this.child === child) this.fail("" + error);
        });
        child.on("exit", (code, signal) => {
            if (this.child === child) this.fail(`exited with ${signal ?? code}`);
        });
    }

    private onReply(line: string): void {
        if (line.trim() === "") return;
        let reply: any;
        try {
            reply = JSON.parse(line);
        } catch (error) {
            this.options.log("Perl::Critic worker sent a line that is not JSON: " + line);
            return;
        }
        switch (reply.type) {
            case "ready":
                this.ready = true;
                this.options.log("Perl::Critic worker is ready with profile " + reply.profile);
                this.pump();
                return;
            case "fatal":
                // Perl::Critic is not installed, or the profile does not load.
                // A new process would say the same.
                this.options.log("Perl::Critic worker cannot run: " + reply.message);
                this.broken = true;
                this.stop();
                for (const request of this.queue.splice(0)) request.finish("failed");
                return;
        }
        const request = this.current;
        if (!request || reply.id !== request.id) return; // A reply to a request that already ended
        switch (reply.type) {
            case "tier":
                request.onTier({ output: reply.output, policies: reply.policies, final: !!reply.final });
                if (reply.final) {
                    this.failures = 0;
                    this.endCurrent("done");
                }
                break;
            case "cancelled":
                this.endCurrent("cancelled");
                break;
            case "error":
                this.options.log("Perl::Critic failed on " + request.file + ": " + reply.message);
                this.endCurrent("failed");
                break;
        }
        this.pump();
    }

    private endCurrent(outcome: CriticOutcome): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        const request = this.current;
        this.current = undefined;
        request?.finish(outcome);
    }

    private fail(reason: string): void {
        this.options.log("Perl::Critic worker " + reason);
        this.child = undefined;
        this.ready = false;
        this.endCurrent("failed");
        if (++this.failures >= MAX_FAILURES) {
            this.options.log(`Perl::Critic worker failed ${MAX_FAILURES} times in a row; checks start a new perl each time from now on`);
            this.broken = true;
            for (const request of this.queue.splice(0)) request.finish("failed");
            return;
        }
        this.pump();
    }

    private stop(): void {
        const child = this.child;
        this.child = undefined;
        this.ready = false;
        if (!child) return;
        try {
            if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
        } catch (error) {
            child.kill("SIGKILL"); // The group is gone; make sure of the worker itself
        }
    }
}

// One worker for each set of arguments, working directory and environment.
// A different profile, or a different directory for the paths in a profile,
// is a different worker, so nothing a policy keeps crosses between them.
export class CriticWorkerPool {
    private workers: Map<string, { worker: CriticWorker; stamp: string }> = new Map();

    // stamp is what must restart the worker when it changes, such as the
    // modification time of the profile.
    get(options: CriticWorkerOptions, stamp: string): CriticWorker {
        const key = JSON.stringify([options.command, options.args, options.cwd, options.env, options.timeout]);
        const held = this.workers.get(key);
        if (held && held.stamp === stamp) return held.worker;
        held?.worker.dispose();
        const worker = new CriticWorker(options);
        this.workers.set(key, { worker, stamp });
        return worker;
    }

    disposeAll(): void {
        for (const { worker } of this.workers.values()) worker.dispose();
        this.workers.clear();
    }
}
