import test from "node:test"
import assert from "node:assert/strict"
import { isAbsolutePath, resolveDirectory } from "./directory-path.ts"

test("isAbsolutePath recognizes posix, drive and UNC roots", () => {
  assert.equal(isAbsolutePath("/home/user/project"), true)
  assert.equal(isAbsolutePath("C:\\Users\\me"), true)
  assert.equal(isAbsolutePath("\\\\server\\share"), true)
  assert.equal(isAbsolutePath("workspace/ai/opencode-mobile"), false)
  assert.equal(isAbsolutePath("./project"), false)
  assert.equal(isAbsolutePath("~/project"), false)
})

test("resolveDirectory keeps absolute paths and strips the trailing slash", () => {
  assert.equal(resolveDirectory("/home/user/project/"), "/home/user/project")
  assert.equal(resolveDirectory("  /home/user/project  "), "/home/user/project")
  assert.equal(resolveDirectory("/home/user/project", "/srv"), "/home/user/project")
})

test("resolveDirectory expands ~ against the server home", () => {
  assert.equal(resolveDirectory("~", "/home/user"), "/home/user")
  assert.equal(resolveDirectory("~/project", "/home/user"), "/home/user/project")
  assert.equal(resolveDirectory("~/project/", "/home/user"), "/home/user/project")
})

test("resolveDirectory resolves relative input against the server home", () => {
  // The regression this file guards: the server rejects a relative location
  // ("Path is not absolute"), so it must never leave the app unresolved.
  assert.equal(resolveDirectory("workspace/ai/opencode-mobile", "/home/user"), "/home/user/workspace/ai/opencode-mobile")
})

test("resolveDirectory refuses to guess without an absolute home", () => {
  assert.equal(resolveDirectory("workspace/ai", null), null)
  assert.equal(resolveDirectory("workspace/ai", undefined), null)
  assert.equal(resolveDirectory("workspace/ai", "relative-home"), null)
  assert.equal(resolveDirectory("   ", "/home/user"), null)
  assert.equal(resolveDirectory(undefined, "/home/user"), null)
  assert.equal(resolveDirectory("~", null), null)
})
