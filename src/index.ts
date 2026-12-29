import type { PluginModule } from "@opencode-ai/plugin";
import { server } from "./v1.ts";
import { setup } from "./v2.ts";

// One object serves both hosts: OpenCode 1.x calls `server`, OpenCode 2.x calls `setup`.
const plugin: PluginModule & { setup: typeof setup } = { id: "opencode-advisor", server, setup };
export default plugin;
