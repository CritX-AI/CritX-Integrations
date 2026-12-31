import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi 1.12 exposes commands over RPC and the tool inventory through ExtensionAPI.
export default function inspect(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.notify(JSON.stringify(pi.getAllTools().map(tool => tool.name)), "info");
  });
}
