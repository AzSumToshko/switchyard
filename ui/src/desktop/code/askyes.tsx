// A question with a yes and a cancel, for a caller that waits for the answer: closing the
// dialog in any way without the yes is a no.
import { useEffect } from "react";
import { openDialog } from "../../components/overlay";

/** Draws nothing; tells when the dialog it is in has left the page. */
function WhenGone({ run }: { run: () => void }) {
  useEffect(() => run, []);
  return null;
}

export const askYes = (title: string, text: string, yes: string): Promise<boolean> => new Promise((resolve) => {
  openDialog((close) => (
    <>
      <WhenGone run={() => resolve(false)} />
      <div className="dialog-body"><h1 id="dialog-title">{title}</h1><p className="muted">{text}</p></div>
      <div className="dialog-foot">
        <span className="grow" />
        {/* Cancel has the keyboard: these questions come right after an Enter (a message sent, a command picked), and a second one must not be a yes. */}
        <button autoFocus onClick={close}>Cancel</button>
        <button className="primary" onClick={() => { resolve(true); close(); }}>{yes}</button>
      </div>
    </>
  ), "confirm");
});
