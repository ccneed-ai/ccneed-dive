import test from "node:test";
import assert from "node:assert/strict";
import { main } from "../src/cli.js";

test("CLI help succeeds without opening a browser", async () => {
  assert.equal(await main(["help"]), 0);
});

test("CLI dry-run emits a no-side-effect plan", async () => {
  assert.equal(await main(["dry-run", "click Continue", "--model", "flash-test", "--endpoint", "http://localhost:9999"]), 0);
});
