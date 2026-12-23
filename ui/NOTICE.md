# What the interface takes from others

A few pieces of the desktop interface are ported from free components published under the MIT
licence. Each was rewritten for this codebase: React and strict TypeScript, the app's own colours
and stylesheets (`src/styles/kit.css`), CSS in place of the animation libraries they used, and no
HTML built from text. Only free items were used; nothing marked Pro, and no copies of paid
components. Each file says at its top what it comes from.

| What | Where here | From | Licence |
| --- | --- | --- | --- |
| A step of an agent: kind, time, state, arguments and result when opened | `src/components/kit/ToolCall.tsx` | affectUI `tool-call-card` ([registry](https://www.affectui.com/r/tool-call-card.json)) | MIT, Copyright (c) 2026 Florian Höller (adfects) |
| "What changed" card | `src/components/kit/ChangeSummary.tsx` | affectUI `change-summary` ([registry](https://www.affectui.com/r/change-summary.json)) | MIT, Copyright (c) 2026 Florian Höller (adfects) |
| "Needs your answer" card | `src/components/kit/DecisionInbox.tsx` | affectUI `decision-inbox` ([registry](https://www.affectui.com/r/decision-inbox.json)) | MIT, Copyright (c) 2026 Florian Höller (adfects) |
| A year of days as a calendar | `src/components/kit/Heatmap.tsx`, `src/components/kit/Tip.tsx` | Arc UI `activity-heatmap` ([registry](https://uiarc.dev/r/activity-heatmap.json)) | MIT, Copyright (c) 2026 Elia Kuratli |
| The readout on stacked daily bars (ideas: the ring, the others stepping back, one gliding bubble) | `src/components/kit/DayBars.tsx` | Arc UI `bar-chart` ([registry](https://uiarc.dev/r/bar-chart.json)), bencho `stacked-bars` ([registry](https://bencho.dev/r/stacked-bars.json)) | MIT, Copyright (c) 2026 Elia Kuratli; MIT, Copyright (c) 2026 Lorenzo Cabra |

Where the licences are published: affectUI
<https://raw.githubusercontent.com/flohoeller/affectui/HEAD/LICENSE>, Arc UI
<https://uiarc.dev/license> (the free part), bencho
<https://raw.githubusercontent.com/cabralorenzo/bencho/HEAD/LICENSE>.

The page, dialog and toast transitions (`src/styles/desktop.css`) are this project's own.

## The licence of the pieces above

The same text for each, with the copyright lines above.

```
MIT License

Copyright (c) 2026 Florian Höller (adfects)
Copyright (c) 2026 Elia Kuratli
Copyright (c) 2026 Lorenzo Cabra

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
