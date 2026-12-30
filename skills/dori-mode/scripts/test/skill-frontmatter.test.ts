import { expect, test } from "bun:test";
import { join } from "node:path";

const root = join(import.meta.dir, "../../../..");
const shipped = [...new Bun.Glob("**/SKILL.md").scanSync({ cwd: root, dot: true })]
  .map((path) => path.replaceAll("\\", "/"))
  .filter((path) => !path.split("/").includes("node_modules"))
  .sort();

test("the scan reaches the skills under setups/ too", () => {
  expect(shipped).toContain("skills/dori-mode/SKILL.md");
  expect(shipped).toContain("skills/dori-mode/setups/agy/agy-subagent/SKILL.md");
});

// An agent skips a skill whose frontmatter is not valid YAML, e.g. an unquoted description holding ": ".
test.each(shipped)("%s has YAML frontmatter with a name and a description", async (path) => {
  const text = await Bun.file(join(root, path)).text();
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  expect(Bun.YAML.parse(frontmatter ?? "")).toMatchObject({
    name: expect.stringMatching(/\S/),
    description: expect.stringMatching(/\S/),
  });
});
