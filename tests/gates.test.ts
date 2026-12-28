import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";

const CLI = resolve("packages/cli/dist/bin.js");

/** A committed repository on `main`, with helpers to edit it and run Kolid. */
function repo(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "kolid-gate-"));
  const cache = mkdtempSync(join(tmpdir(), "kolid-gate-cache-"));
  t.after(() => [root, cache].forEach((d) => rmSync(d, { recursive: true, force: true })));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "pipe" });
  for (const [path, text] of Object.entries(files)) write(path, text);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base");
  // Under this variable a nested test runner reports success without running anything.
  const { NODE_TEST_CONTEXT: _, ...inherited } = process.env;
  const env = { ...inherited, CLAUDE_PROJECT_DIR: "", XDG_CACHE_HOME: cache, NODE_NO_WARNINGS: "1" };
  const run = (args: string[], more: Record<string, string> = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { ...env, ...more }, encoding: "utf8", input: "" });
  const kolid = (...args: string[]) => run(args);
  const stop = (session = "s", active = false) =>
    spawnSync(process.execPath, [CLI, "hook", "stop"], {
      cwd: root, env, encoding: "utf8", input: JSON.stringify({ cwd: root, session_id: session, stop_hook_active: active }),
    });
  return { root, write, git, run, kolid, stop, read: (p: string) => readFileSync(join(root, p), "utf8") };
}

const config = (extra: object) => JSON.stringify({ version: 1, baseRef: "main", domains: {}, ...extra });

describe("Proof of Done", () => {
  const files = {
    "kolid.json": config({ proof: { command: "node check.cjs {files}" } }),
    // Fails when a listed test file contains FAIL.
    "check.cjs": 'for (const f of process.argv.slice(2)) if (require("fs").readFileSync(f, "utf8").includes("FAIL")) process.exit(3);\n',
    "src/price.ts": "export const price = () => 1;\n",
    "src/cart.ts": 'import { price } from "./price";\nexport const total = () => price() * 2;\n',
    "src/other.ts": "export const other = () => 0;\n",
    "test/cart.test.ts": 'import { total } from "../src/cart";\ntotal();\n',
    "test/other.test.ts": 'import { other } from "../src/other";\nother();\n',
    "README.md": "x\n",
  };

  it("selects only tests that reach the change, directly or not", (t) => {
    const r = repo(t, files);
    r.write("src/price.ts", "export const price = () => 2;\n");
    assert.equal(r.kolid("affected").stdout, "test/cart.test.ts\n");
  });

  it("follows .mjs and .cjs modules", (t) => {
    const r = repo(t, {
      "kolid.json": files["kolid.json"],
      "lib/a.cjs": "exports.a = () => 1;\n",
      "lib/b.mjs": 'import { a } from "./a.cjs";\nexport const b = () => a();\n',
      "test/b.test.mjs": 'import { b } from "../lib/b.mjs";\nb();\n',
    });
    r.write("lib/a.cjs", "exports.a = () => 2;\n");
    assert.equal(r.kolid("affected").stdout, "test/b.test.mjs\n");
  });

  describe("when a file holds several symbols", () => {
    const edit = (t: TestContext, extra: Record<string, string>, from: string, to: string, file = "src/lib.ts") => {
      const r = repo(t, { "kolid.json": files["kolid.json"], ...extra });
      const text = r.read(file);
      assert.ok(text.includes(from));
      r.write(file, text.replace(from, to));
      return r.kolid("affected").stdout.split("\n").filter(Boolean);
    };
    const lib = {
      "src/lib.ts": "export const one = () => 1;\nexport const two = () => 2;\nexport const LIMIT = 5;\nconsole.log(LIMIT);\n",
      "src/index.ts": 'export {\n  one,\n  two as second,\n} from "./lib";\n',
      "test/one.test.ts": 'import {\n  one,\n} from "../src/index";\none();\n',
      "test/two.test.ts": 'import { second as s } from "../src/index";\ns();\n',
    };

    it("selects the tests that reach the edited one, through barrels and other names", (t) => {
      assert.deepEqual(edit(t, lib, "=> 1", "=> 3"), ["test/one.test.ts"]);
      assert.deepEqual(edit(t, lib, "=> 2", "=> 3"), ["test/two.test.ts"]);
    });

    it("falls back to the whole file for top-level statements", (t) => {
      assert.deepEqual(edit(t, lib, "console.log(LIMIT)", "console.log(0)"), ["test/one.test.ts", "test/two.test.ts"]);
    });

    const shape = {
      "src/lib.ts": [
        'import { Outside } from "framework";',
        "export class Cart {",
        "  #sum = () => 1;",
        "  total() {",
        "    return this.#sum();",
        "  }",
        "  clear() {",
        "    return 0;",
        "  }",
        "}",
        "export class Hook extends Outside {",
        "  onStart() {",
        "    return 7;",
        "  }",
        "}",
        "",
      ].join("\n"),
      "test/total.test.ts": 'import { Cart } from "../src/lib";\nconst c: any = new Cart();\nc.total();\n',
      "test/clear.test.ts": 'import { Cart } from "../src/lib";\nconst { clear } = new Cart();\nclear();\n',
      "test/hook.test.ts": 'import { Hook } from "../src/lib";\nnew Hook();\n',
      "test/names.test.ts": 'const o = { onStart() {}, total() {} };\no.onStart();\no.total();\n',
    };

    it("reaches members through untyped objects, destructuring and private fields", (t) => {
      assert.deepEqual(edit(t, shape, "=> 1", "=> 2"), ["test/total.test.ts"]);
      assert.deepEqual(edit(t, shape, "return 0", "return 1"), ["test/clear.test.ts"]);
    });

    it("counts code that runs when a file loads, whoever uses its result", (t) => {
      const eager = {
        "src/lib.ts": "export function make() {\n  return 1;\n}\nexport function later() {\n  return 2;\n}\n",
        "src/table.ts": 'import { later, make } from "./lib";\nexport const eager: () => number = wrap(make());\nexport const lazy = () => later();\nexport const other = 3;\nfunction wrap(n: number) {\n  return () => n;\n}\n',
        "test/other.test.ts": 'import { other } from "../src/table";\nother;\n',
      };
      assert.deepEqual(edit(t, eager, "return 1", "return 5"), ["test/other.test.ts"]);
      assert.deepEqual(edit(t, eager, "return 2", "return 5"), []);
    });

    it("runs members of a class with a base outside the repository whenever the class is used", (t) => {
      assert.deepEqual(edit(t, shape, "return 7", "return 8"), ["test/hook.test.ts"]);
    });
  });

  it("selects Go and Python tests, which name no file of their package", (t) => {
    const r = repo(t, {
      "kolid.json": files["kolid.json"],
      "go.mod": "module x.dev/app\n",
      "calc/add.go": "package calc\n\nfunc Add() int {\n\treturn 1\n}\n\nfunc Sub() int {\n\treturn 2\n}\n",
      "calc/use.go": "package calc\n\nfunc Twice() int { return Add() * 2 }\n",
      "calc/twice_test.go": "package calc\n\nfunc TestTwice(t *testing.T) { Twice() }\n",
      "calc/sub_test.go": "package calc_test\n\nimport \"x.dev/app/calc\"\n\nfunc TestSub(t *testing.T) { calc.Sub() }\n",
      "app/core.py": "def one():\n    return 1\n\ndef two():\n    return 2\n",
      "tests/conftest.py": "import pytest\nfrom app.core import one\n\n@pytest.fixture\ndef value():\n    return one()\n",
      "tests/test_value.py": "def test_value(value):\n    assert value\n",
      "tests/test_two.py": "from app.core import two\n\ndef test_two():\n    two()\n",
    });
    const affected = () => r.kolid("affected").stdout.split("\n").filter(Boolean);
    r.write("calc/add.go", r.read("calc/add.go").replace("return 1", "return 3"));
    assert.deepEqual(affected(), ["calc/twice_test.go"]);
    r.git("checkout", "-q", ".");
    r.write("calc/add.go", r.read("calc/add.go").replace("return 2", "return 3"));
    assert.deepEqual(affected(), ["calc/sub_test.go"]);
    r.git("checkout", "-q", ".");
    r.write("app/core.py", r.read("app/core.py").replace("return 2", "return 3"));
    assert.ok(affected().includes("tests/test_two.py"));
    r.write("app/core.py", r.read("app/core.py").replace("return 1", "return 3"));
    assert.deepEqual(affected(), ["tests/test_two.py", "tests/test_value.py"]);
  });

  it("verifies every test that reaches the edited file unless told to go by function", (t) => {
    const two = {
      ...files,
      "src/price.ts": "export const price = () => 1;\nexport const tax = () => 1;\n",
      "test/tax.test.ts": 'import { tax } from "../src/price";\ntax();\n',
    };
    const edit = "export const price = () => 2;\nexport const tax = () => 1;\n";
    const r = repo(t, two);
    r.write("src/price.ts", edit);
    assert.equal(r.kolid("affected").stdout, "test/cart.test.ts\n");
    assert.equal(r.kolid("affected", "--by-file").stdout, "test/cart.test.ts\ntest/tax.test.ts\n");
    assert.match(r.kolid("verify").stdout, /check\.cjs test\/cart\.test\.ts test\/tax\.test\.ts/);

    const narrow = repo(t, { ...two, "kolid.json": config({ proof: { command: "node check.cjs {files}", selection: "symbol" } }) });
    narrow.write("src/price.ts", edit);
    assert.match(narrow.kolid("verify").stdout, /check\.cjs test\/cart\.test\.ts\n/);
    narrow.write("kolid.json", config({ proof: { command: "true", selection: "none" } }));
    assert.match(narrow.kolid("verify").stderr, /proof\.selection/);
  });

  it("indexes to the same graph with any number of threads", (t) => {
    const many = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`src/m${i}.ts`, `import { f${(i + 7) % 150} } from "./m${(i + 7) % 150}";\nexport const f${i} = () => f${(i + 7) % 150}();\n`]));
    const graph = (threads: string) => {
      const r = repo(t, { ...many, "kolid.json": config({}), "a.go": "package a\n\nfunc A() { B() }\n", "b.go": "package a\n\nfunc B() {}\n" });
      const out = r.run(["index"], { KOLID_WORKERS: threads });
      assert.equal(out.status, 0, out.stderr);
      return /graph: .*/.exec(out.stdout + out.stderr)?.[0];
    };
    assert.match(graph("1") ?? "", /nodes/);
    assert.equal(graph("3"), graph("1"));
  });

  it("blocks until the tests pass on this exact code", (t) => {
    const r = repo(t, files);
    assert.equal(r.stop().status, 0, "nothing changed yet");
    r.write("src/price.ts", "export const price = () => 2;\n");
    assert.match(r.stop().stderr, /BLOCKED: the affected tests have not been run/);
    assert.equal(r.kolid("verify").status, 0);
    assert.equal(r.stop().status, 0);

    r.write("README.md", "prose\n");
    assert.equal(r.stop().status, 0, "prose does not undo a test run");
    r.git("add", "-A");
    r.git("checkout", "-qb", "work");
    r.git("commit", "-qm", "work");
    assert.equal(r.stop().status, 0, "committing the tested code keeps its evidence");

    r.write("src/cart.ts", 'import { price } from "./price";\nexport const total = () => price() * 3;\n');
    const stale = r.stop();
    assert.equal(stale.status, 2);
    assert.match(stale.stderr, /changed after the last test run/);
  });

  it("does not accept a failing run or a command the base branch never agreed to", (t) => {
    const r = repo(t, files);
    r.write("test/cart.test.ts", 'import { total } from "../src/cart";\ntotal(); // FAIL\n');
    assert.equal(r.kolid("verify").status, 3);
    assert.match(r.stop().stderr, /tests failed \(exit 3\)/);
    r.write("kolid.json", config({ proof: { command: "true" } }));
    assert.equal(r.kolid("verify").status, 0);
    const swapped = r.stop();
    assert.equal(swapped.status, 2);
    assert.match(swapped.stderr, /differs from the base branch/);
  });

  it("notes untested code without blocking, and stops repeating a block it gave up on", (t) => {
    const r = repo(t, files);
    r.write("src/new.ts", "export const lonely = 1;\n");
    assert.equal(r.kolid("verify").status, 0);
    const untested = r.stop();
    assert.equal(untested.status, 0);
    assert.match(untested.stderr, /no test reaches the changed files/);

    r.write("src/price.ts", "export const price = () => 9;\n");
    assert.deepEqual([r.stop("a").status, r.stop("a", true).status, r.stop("a", true).status], [2, 2, 0]);
    assert.equal(r.stop("b").status, 0, "same code, next turn");
    r.write("src/price.ts", "export const price = () => 10;\n");
    assert.equal(r.stop("c").status, 2, "new code is checked again");
  });
});

describe("style learned from the repository", () => {
  const kebab = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`core/part-${"abcdefghij"[i]}.ts`, `import { x } from "../common/base-lib";\nexport const v${i} = x;\n`]));
  const files = { ...kebab, "common/base-lib.ts": "export const x = 1;\n", "kolid.json": config({}) };

  it("initialises with the naming the repository uses", (t) => {
    const r = repo(t, files);
    assert.equal(r.kolid("style", "init").status, 0);
    assert.equal(JSON.parse(r.read("kolid.json")).style.naming.files, "kebab-case");
    assert.match(r.read(".kolid/style.md"), /Use kebab-case file names/);
    assert.doesNotMatch(r.kolid("style", "check").stderr, /style-file-naming/);
  });

  it("proposes rules with numbers, changes nothing until accepted, and repeats itself exactly", (t) => {
    const r = repo(t, files);
    const before = r.read("kolid.json");
    const first = r.kolid("style", "learn", "--json");
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, r.kolid("style", "learn", "--json").stdout);
    assert.equal(r.read("kolid.json"), before);
    const { proposals } = JSON.parse(first.stdout) as { proposals: Array<{ id: string; follows: number }> };
    assert.deepEqual(proposals.map((p) => [p.id, p.follows]), [["file-naming", 11], ["named-exports", 11], ["imports:common->core", 10]]);
  });

  it("declines to propose from too few examples", (t) => {
    const r = repo(t, { "a-b.ts": "export const a = 1;\n", "cD.ts": "export const c = 1;\n", "kolid.json": config({}) });
    const out = r.kolid("style", "learn");
    assert.match(out.stdout, /skipped file-naming/);
    assert.match(out.stdout, /No convention is clear enough/);
  });

  it("blocks an import against the accepted direction, with tests and allowed type imports exempt", (t) => {
    const r = repo(t, files);
    assert.equal(r.kolid("style", "learn", "--accept", "imports:common->core").status, 0);
    assert.equal(r.stop().status, 0);
    r.write("common/base-lib.ts", 'import type { v0 } from "../core/part-a";\nexport const x = 1;\nexport type V = typeof v0;\n');
    assert.equal(r.stop("t").status, 2, "type imports count by default");
    const cfg = JSON.parse(r.read("kolid.json"));
    cfg.style.architecture.forbiddenImports[0].allowTypeImports = true;
    r.write("kolid.json", JSON.stringify(cfg));
    assert.equal(r.stop("u").status, 0);
    r.write("common/base-lib.ts", 'import { v0 } from "../core/part-a";\nexport const x = v0;\n');
    const blocked = r.stop("v");
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /arch-import-direction at common\/base-lib\.ts:1 .*common must not import from core/);
  });

  it("limits function shape, and lets an already long function be edited", (t) => {
    const body = (n: number) => Array.from({ length: n }, (_, i) => `  s += ${i};`).join("\n");
    const long = (n: number, extra = "") => `export function long(a: number) {\n  let s = a;${extra}\n${body(n)}\n  return s;\n}\n`;
    const r = repo(t, {
      "a.ts": long(12),
      "kolid.json": config({ style: { constraints: { maxFunctionLines: 10, maxNesting: 2, maxParams: 2 } } }),
    });
    r.kolid("check", "--update-baseline");
    r.git("add", "-A");
    r.git("commit", "-qm", "accept the debt that is already there");
    r.write("a.ts", long(12, " // edited"));
    assert.equal(r.kolid("check").status, 0);
    r.write("b.ts", "export const f = (a: number, b: number, c: number) => {\n  if (a) { if (b) { for (;;) { c++; } } }\n};\n");
    const out = r.kolid("check");
    assert.match(out.stderr, /style-max-nesting at b\.ts:1 .*3 levels/);
    assert.match(out.stderr, /style-max-params at b\.ts:1 .*3 parameters/);
  });
});

it("kolid init registers the Stop hook once and keeps the user's hooks", (t) => {
  const r = repo(t, { ".claude/settings.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }) });
  assert.equal(r.kolid("init").status, 0);
  assert.equal(r.kolid("init").status, 0);
  const { hooks } = JSON.parse(r.read(".claude/settings.json")) as { hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> } };
  assert.deepEqual(hooks.Stop.map((e) => e.hooks[0]?.command), ["mine", "kolid hook stop"]);
});

it("reports a base written by another version as outdated and rebuilds it for a gate", (t) => {
  const r = repo(t, { "a.ts": "export const a = 1;\n", "kolid.json": config({ contracts: true }) });
  assert.equal(r.kolid("index").status, 0);
  assert.doesNotMatch(r.kolid("status").stdout, /Outdated/);
  const db = execFileSync("sh", ["-c", "ls .git/kolid/bases/base-*.db"], { cwd: r.root, encoding: "utf8" }).trim();
  execFileSync(process.execPath, ["-e", `const {DatabaseSync}=require("node:sqlite");new DatabaseSync(process.argv[1]).exec("DELETE FROM meta WHERE key='graph_version'")`, join(r.root, db)], { stdio: "pipe" });
  assert.match(r.kolid("status").stdout, /Outdated/);
  assert.equal(r.kolid("check").status, 0);
  assert.doesNotMatch(r.kolid("status").stdout, /Outdated/);
});

it("relinks unchanged callers when a method moves to a base class, without reporting them as changed", (t) => {
  const r = repo(t, {
    "kolid.json": config({}),
    "src/base.ts": "export class Base {}\n",
    "src/child.ts": 'import { Base } from "./base";\nexport class Child extends Base {\n  run() { return 1; }\n}\n',
    "src/index.ts": 'export * from "./child";\n',
    "src/app.ts": 'import { Child } from "./index";\nexport const app = () => new Child().run();\n',
  });
  r.kolid("index");
  r.write("src/base.ts", "export class Base {\n  run() { return 1; }\n}\n");
  r.write("src/child.ts", 'import { Base } from "./base";\nexport class Child extends Base {}\n');
  assert.match(r.kolid("impact", "Base.run").stdout, /src\/app\.ts#app -\[calls\]-> ts:\/\/src\/base\.ts#Base\.run/);
  const diff = r.kolid("diff").stdout;
  assert.match(diff, /Changed files in delta overlay: 2/);
  assert.doesNotMatch(diff, /app\.ts/);
  r.git("checkout", "-q", "src");
  assert.match(r.kolid("impact", "Child.run").stdout, /src\/app\.ts#app -\[calls\]-> ts:\/\/src\/child\.ts#Child\.run/);
});

it("answers Cursor with a follow-up message instead of an exit code", (t) => {
  const r = repo(t, { "a.ts": "export const a = 1;\n", "kolid.json": config({ style: { constraints: { forbidAny: true } } }) });
  r.write("a.ts", "export const a: any = 1;\n");
  const cursor = (loop_count: number) =>
    spawnSync(process.execPath, [CLI, "hook", "stop", "--format", "cursor"], {
      cwd: r.root, encoding: "utf8", input: JSON.stringify({ conversation_id: "c", status: "completed", loop_count }), env: { ...process.env, CLAUDE_PROJECT_DIR: "" },
    });
  const blocked = cursor(0);
  assert.equal(blocked.status, 0);
  assert.match(JSON.parse(blocked.stdout).followup_message, /style-forbid-any at a\.ts:1/);
  assert.equal(cursor(2).stdout, "{}\n", "gives up after the configured retries");
});

it("explains the symbols a question names in one answer", (t) => {
  const r = repo(t, {
    "src/a.ts": 'import { b } from "./b";\nexport function start() {\n  return b();\n}\n',
    "src/b.ts": 'import { finish } from "./c";\nexport const b = () => finish();\n',
    "src/c.ts": "export function finish() {\n  return 42;\n}\n",
    "kolid.json": config({}),
  });
  r.kolid("index");
  const ask = (args: object) => {
    const out = spawnSync(process.execPath, [CLI, "mcp"], {
      cwd: r.root, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" },
      input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kolid_explore", arguments: args } })}\n`,
    });
    return JSON.parse(out.stdout.trim().split("\n")[0] ?? "{}").result.content[0].text as string;
  };
  const text = ask({ query: "How does start reach finish?" });
  assert.match(text, /Path: ts:\/\/src\/a\.ts#start -> ts:\/\/src\/b\.ts#b -> ts:\/\/src\/c\.ts#finish/);
  assert.match(text, /Used by:\n {2}ts:\/\/src\/b\.ts#b \[calls\] src\/b\.ts:2/);
  assert.match(text, /2\t {2}return 42;/);
  assert.ok(ask({ query: "start finish", maxChars: 1000 }).length < 1400);
  assert.match(ask({ query: "nothingLikeThis" }), /No symbols matched/);
});

describe("Duplicate helpers", () => {
  const helper = (name: string, value: string) => [
    `export function ${name}(${value}: string, limit: number) {`,
    `  const parts = ${value}.trim().toLowerCase().split(/\\s+/);`,
    "  if (parts.length > limit) return parts.slice(0, limit).join(\"-\");",
    "  return parts.map((p) => p.replace(/[^a-z0-9]/g, \"\")).filter(Boolean).join(\"-\");",
    "}",
  ].join("\n") + "\n";
  const files = {
    "kolid.json": config({ duplicates: true }),
    "src/slug.ts": helper("slugify", "title"),
    "src/use.ts": 'import { slugify } from "./slug";\nexport const a = slugify("A", 3);\nexport const b = () => slugify("B", 3);\n',
    "src/old.ts": helper("older", "text"),
  };

  it("warns about a new function that repeats one, and says who uses the original", (t) => {
    const r = repo(t, files);
    r.kolid("index");
    assert.doesNotMatch(r.kolid("diff").stdout, /DUPLICATE/);
    r.write("src/post.ts", `export const x = 1;\n${helper("makeSlug", "input")}`);
    assert.match(r.kolid("diff").stdout, /DUPLICATE src\/post\.ts:2 \S+#makeSlug repeats \S+#(?:slugify|older) /);
    assert.equal(r.kolid("check").status, 0);
    assert.equal(r.stop().status, 0);
  });

  it("stays quiet for edits, moves, tests, short functions and other logic", (t) => {
    const r = repo(t, files);
    r.kolid("index");
    r.write("src/old.ts", helper("older", "text").replace("limit)", "limit + 1)"));
    r.git("mv", "src/slug.ts", "src/slugs.ts");
    r.write("src/post.test.ts", helper("makeSlug", "input"));
    r.write("src/short.ts", "export const one = (a: number) => a + 1;\nexport function two(a: number) {\n  return a + 1;\n}\n");
    r.write("src/other.ts", helper("other", "input").replace("toLowerCase", "normalize").replace("slice(0, limit)", "reverse()").replace("filter(Boolean)", "sort()"));
    r.write("src/use.ts", files["src/use.ts"].replace("./slug", "./slugs"));
    const out = r.kolid("diff").stdout;
    assert.match(out, /added +src\/slugs\.ts/);
    assert.doesNotMatch(out, /DUPLICATE/);
  });
});

describe("Risk of symbols without linked callers", () => {
  const files = {
    "kolid.json": config({}),
    "src/a.ts": [
      "export const lonely = () => 1;",
      "export const viaPage = () => 2;",
      "export const viaKey = () => 3;",
      "export class Box { constructor(private n: number) {} open() { return this.n; } }",
      "export class Lid { open() { return 0; } }",
      "export const edited = () => 4;",
      "",
    ].join("\n"),
    "src/b.ts": 'import { Box } from "./a";\nexport const make = () => new Box(1);\nexport function dyn(all: any) { return all.viaKey(); }\nexport const each = (xs: any[]) => xs.map((x) => x.open());\n',
    "src/c.ts": 'import { edited } from "./a";\n// lonely is only named in a comment\nexport const use = () => edited();\n',
    "web/Page.svelte": "<script>import { viaPage } from '../src/a'</script>\n{viaPage()}\n",
    "test/a.test.ts": "export function checks() { return 1; }\n",
  };
  const impact = (r: ReturnType<typeof repo>, name: string) => {
    const out = r.kolid("impact", name).stdout;
    return { risk: /Risk: (\w+)/.exec(out)?.[1], out };
  };

  it("says why the risk is what it is instead of UNKNOWN", (t) => {
    const r = repo(t, files);
    r.kolid("index");
    const lonely = impact(r, "lonely");
    assert.equal(lonely.risk, "LOW");
    assert.match(lonely.out, /Nothing else in this repository names "lonely"/);

    const page = impact(r, "viaPage");
    assert.equal(page.risk, "LOW");
    assert.match(page.out, /web\/Page\.svelte.*\[name_match:0\.50\]/);

    assert.match(impact(r, "viaKey").out, /src\/b\.ts#dyn -\[names\]-> .*partial=true|partial=true[\s\S]*src\/b\.ts#dyn -\[names\]->/);
    assert.match(impact(r, "Box.constructor").out, /users of Box[\s\S]*src\/b\.ts#make/);
    assert.match(impact(r, "checks").out, /Risk: LOW . Test code/);
    assert.match(impact(r, "Lid.open").out, /most it can affect: 2 symbols are named "open"/);
  });

  it("stays UNKNOWN, with places to look, when too many share the name", (t) => {
    const r = repo(t, { ...files, "src/many.ts": Array.from({ length: 12 }, (_, i) => `export function m${i}(x: any) { return x.open(); }\n`).join("") });
    r.kolid("index");
    const open = impact(r, "Lid.open");
    assert.equal(open.risk, "UNKNOWN");
    assert.match(open.out, /used in 13 places\. Check: src\//);
  });

  it("reports the symbols that were edited, by name", (t) => {
    const r = repo(t, files);
    r.kolid("index");
    r.write("src/a.ts", files["src/a.ts"].replace("=> 4", "=> 5"));
    r.write("src/new.ts", "export const fresh = () => 1;\n");
    const out = r.kolid("diff").stdout;
    assert.match(out, /Edited symbols: 2/);
    assert.match(out, /src\/a\.ts#edited: risk=LOW, upstream=1/);
    assert.match(out, /src\/new\.ts#fresh: risk=LOW, upstream=0 \(Nothing else/);
    assert.doesNotMatch(out, /#lonely|UNKNOWN/);
  });
});

describe("Task scope", () => {
  const files = {
    "kolid.json": config({}),
    "src/ui/button.ts": "export const b = 1;\n",
    "src/pay/charge.ts": "export const c = 1;\n",
    "src/pay/old.ts": "export const o = 1;\n",
    "test/pay.test.ts": "export const t = 1;\n",
  };

  it("blocks a change outside what was agreed, and only that", (t) => {
    const r = repo(t, files);
    r.git("checkout", "-qb", "work");
    r.write("src/pay/old.ts", "export const o = 2;\n");
    assert.equal(r.kolid("scope", "set", "src/ui").status, 0);
    assert.equal(r.git("status", "--porcelain").toString().includes("scope.json"), false);
    r.write("src/ui/button.ts", "export const b = 2;\n");
    r.write("test/pay.test.ts", "export const t = 2;\n");
    assert.equal(r.stop().status, 0, "in scope, a test, and a change from before");

    r.write("src/pay/charge.ts", "export const c = 2;\n");
    const stop = r.stop();
    assert.equal(stop.status, 2);
    assert.match(stop.stderr, /src\/pay\/charge\.ts:1 .*outside what was agreed for this task \(src\/ui\)/);
    assert.doesNotMatch(stop.stderr, /old\.ts|button\.ts|pay\.test/);
    r.git("add", "-A");
    r.git("commit", "-qm", "hide it");
    assert.equal(r.kolid("scope").status, 1, "a commit does not hide it");

    assert.equal(r.kolid("scope", "set", "src").status, 1, "a second set would widen it");
    assert.equal(r.kolid("scope", "add", "src/pay/charge.ts").status, 0);
    assert.equal(r.kolid("check").status, 0);
    assert.equal(r.kolid("scope", "clear").status, 0);
    assert.match(r.kolid("scope").stdout, /none set/);
  });

  it("ignores what a merge from the base branch brings, and other branches", (t) => {
    const r = repo(t, files);
    r.git("checkout", "-qb", "other");
    r.git("checkout", "-q", "main");
    r.git("checkout", "-qb", "work");
    r.write("src/ui/button.ts", "export const b = 2;\n");
    r.git("commit", "-qam", "work");
    r.kolid("scope", "set", "src/ui");
    r.git("checkout", "-q", "main");
    r.write("src/pay/charge.ts", "export const c = 3;\n");
    r.git("commit", "-qam", "theirs");
    r.git("checkout", "-q", "work");
    r.git("merge", "-q", "--no-edit", "main");
    assert.equal(r.kolid("scope").status, 0, r.kolid("scope").stdout);
    r.git("checkout", "-q", "other");
    r.write("src/pay/charge.ts", "export const c = 9;\n");
    assert.match(r.kolid("scope").stdout, /another branch/);
  });
});

describe("Standards in the gate", () => {
  const files = { "src/a.ts": "export const a = 1;\n", "test/a.test.ts": 'it("a", () => {\n  expect(1).toBe(1);\n});\n' };
  const skip = (r: ReturnType<typeof repo>) => r.write("test/a.test.ts", 'it.skip("a", () => {\n  expect(1).toBe(1);\n});\n');

  it("warns by default, blocks on request, and can be off", (t) => {
    const warn = repo(t, { ...files, "kolid.json": config({}) });
    skip(warn);
    assert.match(warn.kolid("check").stdout, /look at test\/a\.test\.ts:1: a test is switched off/);
    assert.equal(warn.stop().status, 0);
    const block = repo(t, { ...files, "kolid.json": config({ standards: "block" }) });
    skip(block);
    assert.match(block.stop().stderr, /BLOCKED[\s\S]*a test is switched off/);
    const off = repo(t, { ...files, "kolid.json": config({ standards: "off" }) });
    skip(off);
    assert.doesNotMatch(off.kolid("check").stdout, /switched off/);
  });
});

describe("Probing the tests", () => {
  const files = {
    ".gitignore": "node_modules\n",
    "kolid.json": config({ proof: { command: "node --test {files}" } }),
    "package.json": '{ "type": "module" }\n',
    "src/fee.js": "export const fee = (n) => 0;\n",
    "test/fee.test.js": 'import { test } from "node:test";\nimport { fee } from "../src/fee.js";\ntest("fee", () => { fee(5); });\n',
  };
  const work = "export function fee(n) {\n  if (n > 10) return 2;\n  return 1;\n}\n";

  it("tells a test that checks from one that only runs the code, and leaves the files alone", (t) => {
    const r = repo(t, files);
    r.write("src/fee.js", work);
    const hollow = r.kolid("verify", "--probe");
    assert.equal(hollow.status, 0, hollow.stderr);
    assert.match(hollow.stdout, /2 tried, 0 noticed, 2 not/);
    assert.match(hollow.stdout, /src\/fee\.js:2 ">" changed to "<=", and every test still passed/);
    assert.equal(r.read("src/fee.js"), work);
    assert.match(r.stop().stderr, /do not notice 2 mistake/);

    r.write("test/fee.test.js", 'import { test } from "node:test";\nimport assert from "node:assert";\nimport { fee } from "../src/fee.js";\ntest("fee", () => { assert.equal(fee(5), 1); assert.equal(fee(11), 2); });\n');
    assert.match(r.kolid("verify", "--probe").stdout, /2 tried, 2 noticed, 0 not/);
    assert.equal(r.stop().status, 0);
  });

  it("says so when the tests run something else than the source", (t) => {
    const r = repo(t, { ...files, "built/fee.js": "export const fee = () => 1;\n", "test/fee.test.js": 'import { test } from "node:test";\nimport { fee } from "../built/fee.js";\n// Covers src/fee.js\ntest("fee", () => { fee(5); });\nexport const load = () => import("../src/fee.js");\n' });
    r.write("src/fee.js", work);
    assert.match(r.kolid("verify", "--probe").stdout, /src\/fee\.js: not tried, (?:its tests pass even when it cannot be parsed|no test reaches it)/);
  });

  it("stops a loop that a mistake made endless", (t) => {
    const r = repo(t, files);
    r.write("src/fee.js", "export function fee(n) {\n  let i = 0;\n  while (i < n) i++;\n  return i;\n}\n");
    r.write("test/fee.test.js", files["test/fee.test.js"].replace("fee(5);", "if (fee(5) !== 5 || fee(0) !== 0) throw 1;"));
    assert.match(r.kolid("verify", "--probe=3").stdout, /3 tried, 3 noticed, 0 not/);
  });
});
