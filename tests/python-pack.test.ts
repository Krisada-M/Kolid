import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { diskFiles } from "../packs/syntax/dist/index.js";
import { PythonDomainProvider } from "../packs/python/dist/index.js";

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function project(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kolid-py-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, files);
  return root;
}

/** `source -> target` for each link of a kind, without schemes. */
async function links(root: string, file: string, text: string, kind = "calls"): Promise<string[]> {
  const out = await new PythonDomainProvider().extract({ repoRoot: root, relativePath: file, sourceText: text, sizeBytes: text.length, files: diskFiles(root) });
  const short = (uri: string) => uri.replace(/^\w+:\/\//, "");
  return out.edges.filter((e) => e.kind === kind).map((e) => `${short(e.sourceUri).split("#")[1] ?? "module"} -> ${short(e.targetUri)}`).sort();
}

describe("Python pack", () => {
  const files = {
    "app/__init__.py": "from .models import Cart as Basket\nfrom .util import *\n",
    "app/util.py": "from contextlib import contextmanager\nfrom typing import Iterator\nfrom .models import Cart\n\ndef helper(): ...\n\n@contextmanager\ndef opened() -> Iterator[Cart]:\n    yield Cart()\n\ndef make():\n    return Cart()\n",
    "app/models.py": [
      "class Base:",
      "    def save(self): ...",
      "class Item:",
      "    def price(self): ...",
      "class Cart(Base):",
      "    items: list[Item]",
      "    def __init__(self, first: 'Item | None' = None):",
      "        self.first = first",
      "        self.last = Item()",
      "    @property",
      "    def best(self) -> Item: ...",
      "    @classmethod",
      "    def empty(cls): return cls()",
      "    def total(self): return self.save()",
    ].join("\n") + "\n",
  };

  it("follows relative imports, barrels, star imports and submodules", async (t) => {
    const root = project(t, files);
    assert.deepEqual(await links(root, "main.py", "import app\nimport app.util as u\nfrom app import Basket, helper, models\ndef f():\n    Basket()\n    helper()\n    app.util.make()\n    u.make()\n    models.Item()\n"), [
      "f -> app/models.py#Cart", "f -> app/models.py#Item", "f -> app/util.py#helper", "f -> app/util.py#make", "f -> app/util.py#make",
    ]);
    assert.deepEqual(await links(root, "main.py", "from app import models\n", "imports"), ["module -> app/__init__.py", "module -> app/models.py"]);
  });

  it("knows the type of attributes, properties, results, elements and context managers", async (t) => {
    const root = project(t, files);
    const source = [
      "from app.models import Cart",
      "from app.util import make, opened",
      "def f(c: Cart):",
      "    c.last.price()",
      "    c.first.price()",
      "    c.best.price()",
      "    for i, item in enumerate(c.items): item.price()",
      "    [x.price() for x in c.items]",
      "    make().total()",
      "    Cart.empty().save()",
      "    with opened() as o: o.total()",
      "    unknown().price()",
      "def g(make):",
      "    make()",
    ].join("\n");
    const found = await links(root, "main.py", source);
    assert.equal(found.filter((l) => l === "f -> app/models.py#Item.price").length, 5);
    assert.equal(found.filter((l) => l === "f -> app/models.py#Cart.total").length, 2);
    assert.ok(found.includes("f -> app/models.py#Base.save"));
    assert.ok(!found.some((l) => l.startsWith("g ")));
  });

  it("links self, super and overrides", async (t) => {
    const root = project(t, files);
    const text = "from app.models import Cart\nclass Big(Cart):\n    def save(self):\n        super().save()\n        self.total()\n";
    assert.deepEqual(await links(root, "big.py", text), ["Big.save -> app/models.py#Base.save", "Big.save -> app/models.py#Cart.total"]);
    assert.deepEqual(await links(root, "big.py", text, "extends"), ["Big -> app/models.py#Cart"]);
    assert.deepEqual(await links(root, "big.py", text, "dispatches"), ["Base.save -> big.py#Big.save"]);
  });

  it("feeds the Contract Gate with queries, SQLAlchemy models and environment variables", (t) => {
    const root = project(t, {
      "kolid.json": JSON.stringify({ version: 1, baseRef: "main", domains: {}, contracts: true }),
      ".env.example": "API_KEY=\nREGION=\n",
      "migrations/001.sql": "CREATE TABLE orders (id int, cents int, note text);\n",
      "app/db.py": [
        "import os",
        "from sqlalchemy.orm import mapped_column",
        "class Order(Base):",
        '    __tablename__ = "orders"',
        "    id = mapped_column(Integer, primary_key=True)",
        '    total = mapped_column("cents", Integer)',
        "    note: Mapped[str]",
        "    lines: Mapped[list['Line']] = relationship()",
        "def f(cur, table):",
        '    cur.execute("SELECT cents "',
        '                "FROM orders")',
        '    cur.execute(f"SELECT cents FROM {table}")',
        '    return os.environ["API_KEY"], os.environ.get("REGION")',
      ].join("\n") + "\n",
    });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "base");
    const blocked = () => [...spawnSync(process.execPath, [resolve("packages/cli/dist/bin.js"), "check"], {
      cwd: root, encoding: "utf8", env: { ...process.env, XDG_CACHE_HOME: join(root, ".git", "cache"), NODE_NO_WARNINGS: "1" },
    }).stderr.matchAll(/contract-removed at (\S+)/g)].map((m) => m[1]);
    assert.deepEqual(blocked(), []);
    write(root, { "migrations/002.sql": "ALTER TABLE orders DROP COLUMN cents;\nALTER TABLE orders DROP COLUMN note;\n", ".env.example": "OTHER=\n" });
    assert.deepEqual(blocked(), ["app/db.py:6", "app/db.py:7", "app/db.py:10", "app/db.py:13"]);
  });
});
