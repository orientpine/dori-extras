import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanRoots, git, setup } from "./install-fixture.ts";

afterEach(cleanRoots);

test("with no DORI_SRC it clones into ~/.dori/extras, and a former fork checkout at ~/.dori/src gets one note and is left alone", () => {
  // Given
  const { install } = setup();
  const r = install({ DORI_SRC: "" });
  // Then: the default checkout
  expect(r.code).toBe(0);
  expect(git(join(r.home, ".dori", "extras"), "rev-parse", "--is-inside-work-tree")).toBe("true");
  expect(r.out).not.toContain("former fork");
  // Given: another home with only the former fork's checkout
  const other = setup();
  const fork = join(other.home, ".dori", "src");
  mkdirSync(fork, { recursive: true });
  git(fork, "init", "-q");
  // When
  const again = other.install({ DORI_SRC: "" });
  // Then
  expect(again.code).toBe(0);
  expect(again.out).toContain("note: ~/.dori/src is the former fork's checkout");
  expect(git(fork, "rev-parse", "--git-dir")).toBe(".git");
});
