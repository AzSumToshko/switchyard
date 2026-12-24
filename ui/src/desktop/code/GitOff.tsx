// What stands where git would be in a folder that is not trusted: that source control is off,
// why, and the button that turns it on. The daemon runs no git there (src/ide/gitrun.ts); this
// says so instead of showing its refusal as an error.
import { ListState } from "../../components/basics";
import { GIT_OFF_TEXT, GIT_OFF_WHY } from "../../lib/foldertrust";
import { trustFolder } from "./trust";

export const GitOff = ({ root }: { root: string }) => <ListState kind="empty" title={GIT_OFF_TEXT} text={GIT_OFF_WHY} action={{ label: "Trust this folder", icon: "check", run: () => void trustFolder(root) }} />;
