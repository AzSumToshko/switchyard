# The interface

One React and TypeScript codebase for everything Switchyard shows: the desktop app's windows and
the page a paired phone opens. Bun bundles it (`ui/build.ts`); there is no other build tool.

```
ui/
  desktop/*.html      one page per desktop window: index (main), popup, gauge, terminal, jarvis,
                      display
  phone/index.html    the phone's page
  public/             files copied beside the desktop pages as they are (illustrations)
  src/
    lib/              no React components: types, the daemon bridge, the store, formatting, keys
    components/       what every surface shares: icons, agent marks, dialogs, menus, toasts, markdown
    desktop/          the main window: state.ts, App.tsx, Sidebar.tsx, and a folder per page
                      (code/ is the editor: see docs/editor.md)
    windows/          the tray popup, the usage gauge, the terminal window, Catalina on the screen
                      and her display
    phone/            the phone's page (see.ts and api.ts hold what its pages share)
    styles/           desktop.css (main window, popup, gauge), code.css (the editor, every rule
                      under .code), terminal.css, phone.css, jarvis-avatar.css, display.css
    assets/           files the bundler takes in (the logo)
  zed/                what the editor reuses from Zed, unchanged: languages, themes, icons,
                      keymap (NOTICE.md has the licences; tools/import-zed.ts renews it)
  dist/               build output, not committed
```

`bun run build:ui` writes `ui/dist/desktop` (what the Tauri app shows) and
`ui/dist/phone/index.html` (one file with its script and styles inside, which the daemon is
compiled with and serves). The main window and the small ones are built apart: Bun 1.3.11 gives a
page the wrong script when six or more are split in one build, which leaves that window empty. The
build stops when a page's script is not its own. `bun install` runs it too. `bun run typecheck` checks the daemon and
the interface.

To work on it, use a browser: `DEMO=1 bun dev/ui-dev.ts` (desktop, made-up data) and
`bun dev/phone-dev.ts` (phone). Both rebuild when a source file changed and the page is
reloaded. `bun dev/shot.ts <url> <out.png> [WxH]` takes a picture of a page.

## Rules

- **Types come from the daemon.** `src/lib/types.ts` re-exports the daemon's own types
  (`../../src/*`, type-only). Describe an answer the daemon gives with its type, not with a copy;
  a small local interface only where importing the daemon's file would not typecheck in a
  browser setting. `noUncheckedIndexedAccess` is on. No `any` for convenience, no `@ts-ignore`.
- **Text from tasks, agents, files and git is untrusted.** It goes in as React text children
  only. No `dangerouslySetInnerHTML`, no HTML built from strings, and never into `href` or `src`.
  A link is opened only when it starts with `https://`; a report's may also be `http://` on this
  computer, a dev server (`canOpenLink` in `lib/report.ts`). The markdown renderer makes no links.
- **Everything goes through the bridge** (`src/lib/bridge.ts`): `bridge.get/post` for the
  daemon's API, `bridge.invoke` for the app's own commands, `bridge.subscribe` for state. The
  page never sees the daemon's token. A new Tauri command has to be listed in `app/build.rs`
  and granted to the windows that use it in `app/capabilities`; a window gets nothing by default.
- **The phone's page is one file.** Nothing in `src/phone` may import an asset that becomes a
  file of its own (the build stops if it does), load anything from another origin, or use
  `eval`: the page is served with a policy that allows its own script and style and nothing else.
  It uses only `lib/` and `components/marks`, to stay small.
- **No new dependencies without a reason written in the pull request.** This interface runs in
  an app that can start programs on the computer; every package is code that runs there. The
  whole list: React and React DOM; xterm.js for the terminal window; and for the editor,
  CodeMirror 6 (the text editor itself, with its search, completion, lint, merge view and
  language-server client) and `web-tree-sitter` (the parser Zed's highlighting queries are
  written for). The tree-sitter grammar packages are development dependencies: the build copies
  their `.wasm` files and none of their code. The phone's page gets none of the editor's.
  For the Memory page: three.js (WebGL, its camera controls and its glow) for the universe, and
  `d3-force-3d` (where linked notes settle) for the universe and the graph. Both are MIT, load nothing and add about
  600 KB to the main window's script; writing a 3D engine and an n-body simulation of our own
  would have been more code to keep right than using the ones everybody uses.
- **State**: one small store per surface (`createStore` / `useStore` in `lib/store.ts`), plain
  component state for what one component owns, `useNow()` for anything that shows a duration or
  "5m ago". Dialogs, menus and toasts are opened with functions (`openDialog`, `openMenu`,
  `toast`, `confirmAction`, `attempt` in `components/overlay.tsx`), not kept in page state.
- **Style**: classes from the stylesheets, which carry the layout rules at their top (4px grid,
  one gutter per surface, a five-step type ramp, fixed control heights). Inline `style` only for
  values that come from data (a bar's width, a card's position). No CSS-in-JS.
- **Keyboard and focus**: every dialog traps focus and gives it back; lists move with the arrow
  keys (`lib/keys.ts`); something that acts on click is a `button`, or has `role="button"`,
  `tabIndex` and `pressKey`.
- **Files**: a component alone in its file is `PascalCase.tsx`; a file of several things has a
  lower-case name. Each file starts with a comment saying what it is. Comments say why, in plain
  sentences, above what they explain.

## Adding a page to the main window

1. Add its id to `VIEWS` in `src/desktop/state.ts` and its place in the sidebar's groups
   (`src/desktop/Sidebar.tsx`).
2. Write `src/desktop/<name>/<Name>Page.tsx` (or `pages/<Name>Page.tsx` for a small one) and
   mount it in `src/desktop/App.tsx` beside the others. Pages other than Tasks are mounted
   while shown and unmounted when left: keep what must survive a visit (scroll position, a
   draft) in module state, as `pages/kept-scroll.ts` does.
3. If the page needs a new answer from the daemon, add the route there first and import its type.

## Adding a window

Add `desktop/<name>.html` with a root element and a module script, its entry under
`src/windows/<name>/` (which sets `document.body.dataset.page` to the name, for the build to check), the window itself in `app/src/main.rs`, and a capability file naming the
commands it may call.
