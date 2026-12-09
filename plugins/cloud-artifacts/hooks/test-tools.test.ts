import { expect, test } from "bun:test";
import { hasTimeout } from "./test-tools";

const found = () => "/usr/bin/timeout";
const missing = () => null;

test("hasTimeout finds timeout on PATH", () => {
  expect(hasTimeout(found, { CI: "true" })).toBe(true);
});

test("hasTimeout skips the boot tests on a machine without timeout", () => {
  expect(hasTimeout(missing, {})).toBe(false);
});

test("hasTimeout fails a CI run without timeout", () => {
  expect(() => hasTimeout(missing, { CI: "true" })).toThrow(
    "timeout is missing, so the boot tests cannot run.",
  );
});
