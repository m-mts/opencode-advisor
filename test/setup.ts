import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep the developer's real ~/.config/opencode/advisor.json and WATCHDOG files out of the tests.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "advisor-xdg-"));
