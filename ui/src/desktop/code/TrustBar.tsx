// The bar over the editors that says an open folder is not trusted yet, with the two answers.
// It asks about one folder at a time and blocks nothing: files are read, edited and searched as
// always; language servers, source control and agents wait for the answer (src/ide/trust.ts).
import { Icon } from "../../components/icons";
import { NOT_TRUSTED_TEXT, askedAbout } from "../../lib/foldertrust";
import { pathKey } from "./api";
import { rootFor, useCode } from "./state";
import { hideTrustBar, trustFolder } from "./trust";

export function TrustBar() {
  const roots = useCode((s) => s.roots);
  const trust = useCode((s) => s.trust);
  const hidden = useCode((s) => s.trustHidden);
  // The folder of the tab in front is asked about first.
  const shown = useCode((s) => { const pane = s.panes.find((candidate) => candidate.id === s.activePane); return pane?.tabs.find((candidate) => candidate.id === pane.active)?.path; });
  const root = askedAbout(roots, trust, hidden, shown ? rootFor(shown)?.path : undefined, pathKey);
  if (!root) return null;
  return (
    <div className="code-notice trust-bar" role="status">
      <Icon name="alert" />
      {/* With several folders open, the one that is meant is named; its path is the folder's own text. */}
      <span className="grow">{roots.length > 1 ? <strong title={root.path}>{`${root.name}: `}</strong> : null}{NOT_TRUSTED_TEXT}</span>
      <button className="small" onClick={() => void trustFolder(root.path)}>Trust this folder</button>
      <button className="small quiet" title="Hide this until the app is started again. The status bar keeps saying it." onClick={() => hideTrustBar(root.path)}>Not now</button>
    </div>
  );
}
