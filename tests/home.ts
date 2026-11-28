// Points Switchyard at a throwaway home folder. Import this before anything from src/.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SWITCHYARD_HOME ??= mkdtempSync(join(tmpdir(), "switchyard-test-"));
export const TEST_HOME = process.env.SWITCHYARD_HOME;
