# Grammars kept here

A grammar is a tree-sitter parser compiled to WebAssembly. Most come from npm packages (the
`tree-sitter-*` entries in `ui/package.json`); `ui/build.ts` copies their `.wasm` files next to
the interface. The two below are published only as release files, so they are kept in the
repository, with where they came from and what they must hash to.

| File | From | SHA-256 |
| --- | --- | --- |
| `tree-sitter-markdown.wasm` | github.com/tree-sitter-grammars/tree-sitter-markdown, release v0.5.4 | `16180dbb66f40dcb540fc76075f35f528b6686b7c8db0aaacb3b55d1a1098f26` |
| `tree-sitter-markdown_inline.wasm` | the same release | `62de423b11e6e6b6bb69f63be9acb51b945914a5039fd9b1da0ecaab7a39c6f3` |

Both are under the MIT licence (Copyright (c) 2021 Matthias Deiml).
