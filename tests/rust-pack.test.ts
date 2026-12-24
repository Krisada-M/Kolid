import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { RustDomainProvider } from "../packs/rust/dist/index.js";
import { diskFiles } from "../packs/syntax/dist/index.js";

function project(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "kolid-rs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const provider = new RustDomainProvider();
  return async (file: string, kind = "calls") => {
    const text = files[file] as string;
    const out = await provider.extract({ repoRoot: root, relativePath: file, sourceText: text, sizeBytes: text.length, files: diskFiles(root) });
    const short = (uri: string) => uri.replace(/^\w+:\/\//, "");
    return out.edges.filter((e) => e.kind === kind).map((e) => `${short(e.sourceUri).split("#")[1] ?? "file"} -> ${short(e.targetUri)}`).sort();
  };
}

describe("Rust pack", () => {
  const files = {
    "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
    "crates/store/Cargo.toml": '[package]\nname = "my-store"\n',
    "crates/store/src/lib.rs": "pub mod item;\nmod store;\npub use store::*;\npub trait Close { fn close(&self); fn twice(&self) { self.close(); } }\n",
    "crates/store/src/item.rs": "#[derive(Default)]\npub struct Item { pub cost: u8 }\nimpl Item { pub fn price(&self) -> u8 { self.cost } }\npub enum Shape { One(Item), Two { inner: Item }, Zero }\n",
    "crates/store/src/store.rs": [
      "use std::{collections::HashMap, sync::{Arc, Mutex}};",
      "use crate::item::{self, Item as Thing};",
      "pub struct Store { items: Vec<Arc<Thing>>, by_name: HashMap<String, Thing>, last: Mutex<Option<Thing>> }",
      "pub fn open(name: &str) -> Result<Store, Error> { todo!() }",
      "impl Store {",
      "    pub fn first(&self) -> Option<&Thing> { None }",
      "    fn all(&self) {",
      "        for (i, item) in self.items.iter().enumerate() { item.price(); }",
      "        for (_, item) in &self.by_name { item.price(); }",
      "        self.items.iter().map(|i| i.price());",
      "        if let Some(last) = self.last.lock().unwrap().as_ref() { last.price(); }",
      "        println!(\"{}\", self.first().unwrap().price());",
      "    }",
      "}",
      "impl super::Close for Store { fn close(&self) {} }",
      "#[cfg(test)]",
      "mod tests { use super::*; #[test] fn opens() { open(\"x\").unwrap().first(); } }",
    ].join("\n"),
    "crates/app/Cargo.toml": '[package]\nname = "app"\n[dependencies]\nmy-store = { path = "../store" }\n',
    "crates/app/src/main.rs": [
      "use my_store::{item::Shape, open, Close, Store};",
      "mod util;",
      "fn run(shape: Shape) -> Result<(), Error> {",
      "    let store = open(\"x\")?;",
      "    store.twice();",
      "    let store = store.first().unwrap();",
      "    store.price();",
      "    match shape { Shape::One(item) => item.price(), Shape::Two { inner } => inner.price(), Shape::Zero => 0 };",
      "    util::helper(my_store::item::Item::default().price());",
      "    let open = |x: &str| 1;",
      "    open(\"y\");",
      "}",
    ].join("\n"),
    "crates/app/src/util.rs": "pub fn helper(n: u8) {}\n",
  };
  const count = (links: string[], link: string) => links.filter((l) => l === link).length;

  it("follows modules, re-exports, workspace crates, shadowing and patterns", async (t) => {
    const links = await project(t, files)("crates/app/src/main.rs");
    assert.equal(count(links, "run -> crates/store/src/store.rs#open"), 1);
    assert.equal(count(links, "run -> crates/store/src/lib.rs#Close.twice"), 1);
    assert.equal(count(links, "run -> crates/store/src/store.rs#Store.first"), 1);
    assert.equal(count(links, "run -> crates/store/src/item.rs#Item.price"), 4);
    assert.equal(count(links, "run -> crates/app/src/util.rs#helper"), 1);
    assert.equal(links.length, 8);
  });

  it("knows what collections, locks, closures and macros hold", async (t) => {
    const links = await project(t, files)("crates/store/src/store.rs");
    assert.equal(count(links, "Store.all -> crates/store/src/item.rs#Item.price"), 5);
    assert.deepEqual(links.filter((l) => l.startsWith("tests.opens")), ["tests.opens -> crates/store/src/store.rs#Store.first", "tests.opens -> crates/store/src/store.rs#open"]);
  });

  it("links files, traits and their implementations", async (t) => {
    const links = project(t, files);
    assert.deepEqual(await links("crates/store/src/store.rs", "implements"), ["Store -> crates/store/src/lib.rs#Close"]);
    assert.deepEqual(await links("crates/store/src/store.rs", "dispatches"), ["Close.close -> crates/store/src/store.rs#Store.close"]);
    assert.ok((await links("crates/app/src/main.rs", "imports")).includes("file -> crates/store/src/store.rs"));
  });

  it("finds a type through a glob import whatever was asked first", async (t) => {
    const links = project(t, {
      "Cargo.toml": '[workspace]\nmembers = ["a", "b"]\n',
      "a/Cargo.toml": '[package]\nname = "types"\n',
      "a/src/lib.rs": "pub enum Lang { Go }\nimpl Lang { pub fn tag(&self) {} }\n",
      "b/Cargo.toml": '[package]\nname = "app"\n[dependencies]\ntypes = { path = "../a" }\n',
      "b/src/lib.rs": "pub use types::*;\nfn run(a: Option<String>, l: &Lang) {\n    use Lang::*;\n    missing();\n    l.tag();\n}\n",
    });
    assert.deepEqual(await links("b/src/lib.rs"), ["run -> a/src/lib.rs#Lang.tag"]);
  });

  it("finds a method that a third crate adds to a type, whichever file is read first", async (t) => {
    const files = {
      "Cargo.toml": '[workspace]\nmembers = ["a", "b", "c"]\n[workspace.dependencies]\ntypes = { path = "a" }\naudit = { path = "b" }\n',
      "a/Cargo.toml": '[package]\nname = "types"\n',
      "a/src/lib.rs": "pub struct User;\n",
      "b/Cargo.toml": '[package]\nname = "audit"\n[lib]\npath = "./src/lib.rs"\n[dependencies]\ntypes.workspace = true\n',
      "b/src/lib.rs": "use types::User;\npub trait Named { fn name(&self); }\nimpl Named for User { fn name(&self) {} }\n",
      "c/Cargo.toml": '[package]\nname = "app"\n[dependencies]\ntypes.workspace = true\naudit = { workspace = true }\n',
      "c/src/lib.rs": "use types::User;\nmod other;\nfn run(u: &User) { u.name(); }\n",
      "c/src/other.rs": "use audit::Named;\n",
    };
    const expected = ["run -> b/src/lib.rs#User.name"];
    assert.deepEqual(await project(t, files)("c/src/lib.rs"), expected);
    const links = project(t, files);
    await links("b/src/lib.rs");
    assert.deepEqual(await links("c/src/lib.rs"), expected);
  });

  it("keeps a use inside a function to its own file", async (t) => {
    const files = {
      "Cargo.toml": '[package]\nname = "app"\n',
      "src/lib.rs": "mod a;\nmod b;\n",
      "src/a.rs": "pub fn go() {}\nfn inner() { use crate::a::go as hidden; hidden(); }\n",
      "src/b.rs": "use crate::a::*;\nfn run() { hidden(); go(); }\n",
    };
    const links = project(t, files);
    assert.deepEqual(await links("src/a.rs"), ["inner -> src/a.rs#go"]);
    assert.deepEqual(await links("src/b.rs"), ["run -> src/a.rs#go"]);
  });

  it("reads long call chains in reasonable time", async (t) => {
    const chain = Array.from({ length: 80 }, (_, i) => `.route("/${i}", get(f))`).join("\n");
    const links = project(t, { "Cargo.toml": '[package]\nname = "web"\n', "src/lib.rs": `fn f() {}\nfn app() { Router::new()\n${chain}; }\n` });
    const started = Date.now();
    await links("src/lib.rs");
    assert.ok(Date.now() - started < 2000);
  });

  it("ends when glob imports form a cycle", async (t) => {
    const names = Array.from({ length: 40 }, (_, i) => `m${i}`);
    const links = project(t, {
      "Cargo.toml": '[package]\nname = "loop"\n',
      "src/lib.rs": `${names.map((n) => `mod ${n};\nuse ${n}::*;`).join("\n")}\n`,
      ...Object.fromEntries(names.map((n) => [`src/${n}.rs`, `use super::*;\nuse crate::m0::*;\npub fn f_${n}() { missing(); f_m0(); other(); }\n`])),
    });
    const started = Date.now();
    assert.deepEqual(await links("src/m7.rs"), ["f_m7 -> src/m0.rs#f_m0"]);
    assert.ok(Date.now() - started < 3000);
  });
});
