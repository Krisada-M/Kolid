# ADR-0005: Names Stored Once, Files Read in Threads

- **Status:** Accepted
- **Context:** On a repository of 7,500 files (coder) indexing took 66 s and 276 MB, and `kolid affected` up to 28 s. Most of the store was the same symbol names written again for every link. Most of the time went to parsing files that only lend their declarations to another.
- **Decision:**
  1. Each name is stored once in `uris`, links hold numbers, and `edges` is a view over `edge_rows`. The base is filled before its indexes are made. `GRAPH_VERSION` is 4, so older stores are rebuilt.
  2. A Go or Rust file read only for its declarations is parsed without function bodies.
  3. After an edit, only files that mention a changed name are read again. Barrels and importers of deleted files always are.
  4. Files of a commit are read by up to four threads from 400 files up. One thread writes, in the order of the files. `KOLID_WORKERS` sets the number by hand. Plugins stay in the main thread.
  5. A link must not depend on which file was read first. A Rust crate is therefore read with all its dependencies.
  6. `kolid verify` runs every test that reaches an edited file. `proof.selection: "symbol"` narrows it to edited functions.
- **Consequences:** Measured on two cores:

  | Project | Index | Store | `kolid diff` after an edit |
  | :-- | --: | --: | --: |
  | coder (7,500 files) | 77 s to 38 s | 276 to 73 MB | 9.8 s to 1.7 s |
  | windmill (8,300 files) | 59 s to 38 s | 121 to 40 MB | 6.9 s to 1.5 s |
  | NestJS (2,600 files) | 7.6 s to 6.4 s | 36 to 11 MB | not compared |
  | caddy (430 files) | 5.4 s to 3.3 s | 15 to 5 MB | not compared |

  Threads use more memory, since each has its own parsers: indexing coder peaks at 2.1 GB with two and 1.2 GB with one. No thread is started without 1 GB free for it. Machines with one core gain only the rest.
