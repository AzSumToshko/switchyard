// Which file names say a file holds secrets. Kept apart from run.ts, which runs git and so reaches
// the editor's modules: the commit code (src/gitops.ts) is imported by the editor itself, and must
// not import them back.
import { secretFile } from "../../reportkit";

/** A template of settings, meant to be shared: its name is not a reason to refuse it (its text is still read). */
const TEMPLATE = /(?:^|[\\/])(?:\.env\.(?:example|sample|template|dist|defaults)|example\.env|sample\.env)$/i;
/** Names the user asked for besides reportkit's: anything beginning with .env or credentials. */
const MORE_SECRET_NAMES = /(?:^|[\\/])(?:\.env[^\\/]*|credentials[^\\/]*)$/i;

/** Whether a file's name says it holds secrets: .env files, keys and certificates, credentials. */
export function secretLookingFile(path: string): boolean {
  if (TEMPLATE.test(path)) return false;
  return secretFile(path) || MORE_SECRET_NAMES.test(path);
}
