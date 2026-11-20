import assert from "node:assert/strict";
import test from "node:test";

// The repo declares Node 22 in `engines` and `.node-version`; CI and local runs
// on another major would diverge from the supported baseline silently.
test("running Node is the declared major", () => {
  assert.equal(process.versions.node.split(".")[0], "22", `expected Node 22, got ${process.versions.node}`);
});
