# What comes from Zed

Switchyard's editor reuses parts of [Zed](https://github.com/zed-industries/zed). Zed's editor
itself is written in Rust for Zed's own interface toolkit and cannot run inside this interface;
what is reused is the part that is data, and two small algorithms carried over by hand.
`tools/import-zed.ts` copies the data from a Zed checkout; `VERSION.json` says which Zed.

| What | Where here | From (in Zed) | Licence |
| --- | --- | --- | --- |
| Language settings and tree-sitter queries (highlighting, outline, injections, brackets, indents) | `languages/` | `crates/grammars/src/*`, `extensions/html/languages/html` | GPL-3.0-or-later |
| Key bindings | `keymaps/default-windows.json` | `assets/keymaps/default-windows.json` | GPL-3.0-or-later |
| Default settings (read for defaults such as which files are never listed) | `settings/default.jsonc` | `assets/settings/default.json` | GPL-3.0-or-later |
| Which file gets which icon | `icons/file-types.json` | `crates/theme/src/icon_theme.rs` | GPL-3.0-or-later |
| File icons | `icons/file_icons/` | `assets/icons/file_icons` | see `icons/LICENSES` |
| Themes: One, Ayu, Gruvbox | `themes/` | `assets/themes` | each folder's `LICENSE` (MIT) |
| The fuzzy matcher behind "go to file" | `src/ide/fuzzy.ts` | `crates/fuzzy/src/matcher.rs`, `paths.rs` (ported to TypeScript) | GPL-3.0-or-later |

The full text of the GPL is in `LICENSE-GPL` (the same text as `LICENSE` at the top of the
repository).

## What this means for Switchyard's own licence

A copy of Switchyard that includes the GPL parts above is, as a whole, a work that has to be
passed on under the GPL: whoever receives the installer must be able to get the complete source
under GPL-3.0-or-later. So from version 0.17.0, the first with the editor, all of Switchyard is
under GPL-3.0-or-later (it was MIT before, and those versions stay MIT). The source of each version
is attached to its release on the public releases page, beside the installer
(GitHub's "Source code" archives of each release tag); `SOURCE.md` at the top of the repository says so and also offers it
on request, the installer carries it, and Settings repeats it. The themes and icons are under permissive
licences, which the GPL allows inside it.

Each file taken from Zed is unchanged, so `git diff` after running the import tool against a
newer Zed shows exactly what changed upstream.
