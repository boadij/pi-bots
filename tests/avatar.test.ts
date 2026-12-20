import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { detectEnvironment, renderAvatar, type AvatarEnvironment } from "../extensions/core/avatar.ts";

const jpeg = createRequire(import.meta.url)("jpeg-js") as typeof import("jpeg-js");
const environments: AvatarEnvironment[] = ["windows", "macos", "linux", "docker", "default"];

test("detector maps platforms and the Linux-only Docker marker", () => {
  const present = () => true;
  const absent = () => false;
  assert.equal(detectEnvironment("darwin", present), "macos");
  assert.equal(detectEnvironment("win32", absent), "windows");
  assert.equal(detectEnvironment("linux", present), "docker");
  assert.equal(detectEnvironment("linux", absent), "linux");
  assert.equal(detectEnvironment("linux", () => { throw new Error("unavailable"); }), "linux");
  assert.equal(detectEnvironment("freebsd", present), "default");
});

test("detector does not probe the marker outside Linux", () => {
  let probes = 0;
  const probe = () => { probes++; return true; };
  detectEnvironment("darwin", probe);
  detectEnvironment("win32", probe);
  detectEnvironment("freebsd", probe);
  assert.equal(probes, 0);
});

test("every explicit environment renders a deterministic 512x512 JPEG", () => {
  for (const environment of environments) {
    const first = renderAvatar("example_bot", environment);
    const second = renderAvatar("example_bot", environment);
    assert.ok(first.equals(second), environment);
    assert.deepEqual([...first.subarray(0, 2)], [0xff, 0xd8]);
    const decoded = jpeg.decode(first, { useTArray: true });
    assert.equal(decoded.width, 512);
    assert.equal(decoded.height, 512);
  }
});

test("explicit unknown-platform default matches implicit default rendering", () => {
  // On an unknown platform the detector falls back to the legacy renderer;
  // the explicit default environment is that same legacy path.
  assert.equal(detectEnvironment("freebsd", () => true), "default");
  assert.ok(renderAvatar("example_bot", "default").equals(renderAvatar("example_bot", detectEnvironment("freebsd", () => true))));
});

test("different environments produce different images for the same seed", () => {
  const rendered = environments.map((environment) => renderAvatar("example_bot", environment).toString("hex"));
  assert.equal(new Set(rendered).size, environments.length);
});
