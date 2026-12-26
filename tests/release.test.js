import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { verifyChangelog, verifyReleaseIdentity } from "../scripts/verify-release.mjs";

const manifest = {
    name: "@ynode/example",
    version: "1.2.3",
    publishConfig: { access: "public" },
};

test("release identity accepts an aligned clean SemVer", () => {
    assert.doesNotThrow(() => verifyReleaseIdentity(manifest, "v1.2.3"));
    assert.doesNotThrow(() => verifyChangelog("#### [v1.2.3]\n", "v1.2.3"));
});

test("release identity rejects build metadata and mismatched artifacts", () => {
    assert.throws(
        () => verifyReleaseIdentity({ ...manifest, version: "1.2.3+build" }, "v1.2.3"),
        /clean X\.Y\.Z SemVer/u,
    );
    assert.throws(() => verifyReleaseIdentity(manifest, "v1.2.4"), /does not match/u);
    assert.throws(() => verifyChangelog("#### [v1.2.2]\n", "v1.2.3"), /does not match/u);
});

test("the v2 runtime floor matches the lockfile and package smoke matrix", () => {
    const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
    const engines = JSON.parse(read("package.json")).engines;
    assert.equal(engines.node, ">=22.13.0");
    assert.deepEqual(JSON.parse(read("package-lock.json")).packages[""].engines, engines);
    const matrix = read(".github/workflows/ci.yml").match(/node-version:\s*(\[[^\n]+\])/u);
    assert.deepEqual(JSON.parse(matrix[1]), ["22.13.0", "24.0.0", "26.0.0"]);
    assert.match(read(".github/workflows/package-smoke.yml"), /node-version:\s*"22\.13\.0"/u);
});
