// node --test out/test/
import { test } from "node:test";
import * as assert from "assert";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getCheckoutRoot, findUpwards, getIncPaths } from "../utils";
import { NavigatorSettings } from "../types";

// A checkout with a .git file, as a git worktree has, and a module and a test in it.
function checkout(): string {
    const top = mkdtempSync(join(tmpdir(), "navigator-test-"));
    const root = join(top, "dist");
    mkdirSync(join(root, "lib", "Foo"), { recursive: true });
    mkdirSync(join(root, "t", "fixtures"), { recursive: true });
    writeFileSync(join(root, ".git"), "gitdir: /bogus\n");
    writeFileSync(join(root, "lib", "Foo", "Bar.pm"), "package Foo::Bar;\n1;\n");
    return root;
}

const settings = { includePaths: [], includeLib: true, logging: false } as unknown as NavigatorSettings;

test("the checkout root of a file is the nearest directory with a .git", () => {
    const root = checkout();
    assert.equal(getCheckoutRoot(join(root, "lib", "Foo", "Bar.pm")), root);
    assert.equal(getCheckoutRoot(join(root, "t", "fixtures", "x.t")), root, "a file in a subdirectory of t/ belongs to the same checkout");
    rmSync(join(root, ".git"));
    assert.equal(getCheckoutRoot(join(root, "lib", "Foo", "Bar.pm")), undefined, "a file in no checkout has no root");
    rmSync(join(root, ".."), { recursive: true });
});

test("a profile is found in the directory of the file or above, but not above the root", () => {
    const root = checkout();
    const file = join(root, "lib", "Foo", "Bar.pm");
    writeFileSync(join(root, "..", ".perlcriticrc"), "");
    assert.equal(findUpwards(file, ".perlcriticrc", root), undefined, "a profile above the checkout is not the checkout's");
    writeFileSync(join(root, ".perlcriticrc"), "");
    assert.equal(findUpwards(file, ".perlcriticrc", root), join(root, ".perlcriticrc"), "the profile at the root counts");
    writeFileSync(join(root, "lib", ".perlcriticrc"), "");
    assert.equal(findUpwards(file, ".perlcriticrc", root), join(root, "lib", ".perlcriticrc"), "the nearest profile wins");
    rmSync(join(root, ".."), { recursive: true });
});

test("the lib of the file's own checkout comes before the lib of a workspace folder", () => {
    const root = checkout();
    const other = checkout();
    const folders = [{ uri: "file://" + other, name: "other" }];
    const paths = getIncPaths(folders, settings, join(root, "t", "fixtures", "x.t"));
    assert.deepEqual(paths, ["-I", join(root, "lib"), "-I", join(other, "lib")]);
    assert.deepEqual(getIncPaths(folders, settings), ["-I", join(other, "lib")], "without a file, only the workspace folders");
    const same = getIncPaths([{ uri: "file://" + root, name: "root" }], settings, join(root, "lib", "Foo", "Bar.pm"));
    assert.deepEqual(same, ["-I", join(root, "lib")], "a checkout that is also the workspace folder is named once");
    rmSync(join(root, ".."), { recursive: true });
    rmSync(join(other, ".."), { recursive: true });
});
