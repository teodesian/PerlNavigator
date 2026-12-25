// node --test out/test/
import { test } from "node:test";
import * as assert from "assert";
import { CriticWorker, CriticTier, CriticWorkerOptions } from "../criticWorker";

// Fake workers, as perl one-liners that speak the protocol of criticWrapper.pl.
const readRequest = 'my $h = <STDIN>; my ($id) = $h =~ /"id":(\\d+)/; my ($n) = $h =~ /"bytes":(\\d+)/; read(STDIN, my $src, $n);';
const fakes = {
    // Answers each request in two tiers.
    twoTiers: '$| = 1; print qq({"type":"ready"}\\n); while (1) { ' + readRequest + ' last if !defined $h; print qq({"type":"tier","id":$id,"final":false,"policies":["A"],"output":"~|~5~|~1~|~1~|~first~|~A~||~"}\\n); print qq({"type":"tier","id":$id,"final":true,"policies":["B"],"output":"~|~5~|~2~|~1~|~second~|~B~||~"}\\n); }',
    // Cannot load its profile.
    fatal: '$| = 1; print qq({"type":"fatal","message":"no profile"}\\n);',
    // Dies on every request.
    crashes: '$| = 1; print qq({"type":"ready"}\\n); <STDIN>; exit 3;',
    // Never answers.
    hangs: '$| = 1; print qq({"type":"ready"}\\n); sleep 60;',
    // Answers one request after a second, and each later one at once.
    slowFirst: '$| = 1; print qq({"type":"ready"}\\n); my $first = 1; while (1) { ' + readRequest + ' last if !defined $h; sleep 1 if $first; $first = 0; print qq({"type":"tier","id":$id,"final":true,"policies":[],"output":""}\\n); }',
};

function worker(script: string, timeout = 5000): { worker: CriticWorker; log: string[] } {
    const log: string[] = [];
    const options: CriticWorkerOptions = { command: "perl", args: ["-e", script], env: process.env, timeout, log: (m) => log.push(m) };
    return { worker: new CriticWorker(options), log };
}

test("a worker reports each tier as it arrives, and done after the final one", async () => {
    const { worker: w } = worker(fakes.twoTiers);
    const tiers: CriticTier[] = [];
    const outcome = await w.critique("/bogus/A.pm", "my $x;\n", 100, (tier) => tiers.push(tier));
    assert.equal(outcome, "done");
    assert.deepEqual(
        tiers.map((t) => [t.policies, t.final]),
        [
            [["A"], false],
            [["B"], true],
        ],
        "the tiers arrive in order, and only the last is final"
    );
    const second = await w.critique("/bogus/A.pm", "my $y;\n", 100, () => {});
    assert.equal(second, "done", "the same process answers the next request");
    w.dispose();
});

test("a worker that cannot load its profile fails at once, and is not started again", async () => {
    const { worker: w } = worker(fakes.fatal);
    assert.equal(await w.critique("/bogus/A.pm", "1;\n", 100, () => {}), "failed");
    assert.ok(w.broken, "the server goes back to a perl for each check");
    assert.equal(await w.critique("/bogus/A.pm", "1;\n", 100, () => {}), "failed");
});

test("a worker that dies is started again, until it has failed three times in a row", async () => {
    const { worker: w, log } = worker(fakes.crashes);
    for (let i = 1; i <= 3; i++) {
        assert.equal(await w.critique("/bogus/A.pm", "1;\n", 100, () => {}), "failed", `request ${i} fails, so the caller can start perl for it`);
    }
    assert.ok(w.broken, "after three failures the worker is given up");
    assert.equal(log.filter((m) => m.startsWith("Starting Perl::Critic worker")).length, 3, "it was started once for each request");
});

test("a request that takes longer than the timeout ends in timeout, and the worker is stopped", async () => {
    const { worker: w } = worker(fakes.hangs, 300);
    const started = Date.now();
    assert.equal(await w.critique("/bogus/A.pm", "1;\n", 100, () => {}), "timeout");
    assert.ok(Date.now() - started < 3000, "the timeout, not the fake, ended the request");
    assert.ok(!w.broken, "a timeout does not give up on the worker");
    w.dispose();
});

test("a queued request whose signal fires is cancelled without being sent", async () => {
    const { worker: w } = worker(fakes.slowFirst);
    const first = w.critique("/bogus/A.pm", "1;\n", 100, () => {});
    const controller = new AbortController();
    let secondTiers = 0;
    const second = w.critique("/bogus/A.pm", "2;\n", 100, () => secondTiers++, controller.signal);
    controller.abort();
    assert.equal(await second, "cancelled");
    assert.equal(await first, "done", "the request ahead of it is not disturbed");
    const third = await w.critique("/bogus/A.pm", "3;\n", 100, () => {});
    assert.equal(third, "done", "the next request gets its own answer, not that of the cancelled one");
    assert.equal(secondTiers, 0);
    w.dispose();
});
