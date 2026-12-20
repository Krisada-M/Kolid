export interface DisposableWasmTree {
  delete(): void;
}

/**
 * Enforce Kolid Invariant #7: every WASM parse tree MUST be deleted in finally
 * to prevent WASM heap leaks and segfaults under repeated indexing.
 */
export function withWasmTree<T extends DisposableWasmTree, R>(
  tree: T,
  fn: (tree: T) => R,
): R {
  try {
    return fn(tree);
  } finally {
    tree.delete();
  }
}
