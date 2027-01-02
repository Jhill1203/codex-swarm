/**
 * Shared Pi & Oh My Pi (OMP) zero-dependency extension.
 * Loaded via `-e <path>` so Pi and OMP workers get native `post_message`,
 * `read_board`, and `swarm` tools wired to SwarmRuntime's local BoardBridge.
 */
import { callBoardBridge } from "../board-bridge.mjs";
import { getPiExtensionTools } from "../worker-tools-manifest.mjs";

export default function swarmBoardExtension(pi) {
  const socketPath = process.env.SWARM_BRIDGE_SOCK || "";
  const token = process.env.SWARM_BRIDGE_TOKEN || "";
  if (!socketPath || !token || typeof pi?.registerTool !== "function") return;

  for (const spec of getPiExtensionTools()) {
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: spec.parameters,
      async execute(_toolCallId, params) {
        try {
          const res = await callBoardBridge({
            socketPath,
            token,
            tool: spec.name,
            arguments: params && typeof params === "object" ? params : {},
          });
          return {
            content: [{ type: "text", text: String(res?.text ?? "") }],
            details: { success: Boolean(res?.success) },
            isError: !res?.success,
          };
        } catch (err) {
          return {
            content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }],
            details: { success: false },
            isError: true,
          };
        }
      },
    });
  }
}
