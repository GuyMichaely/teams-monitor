// The PC runs the existing Cloudflare tunnel by its token (TUNNEL_TOKEN in .env, user
// decision November 28, 2026). It knows nothing about the tunnel's public address: the
// DNS record that points at the tunnel lives in Cloudflare only.
import { join } from "node:path";
import { DATA_DIR } from "./local-paths.mjs";

export const TUNNEL_TOKEN_ENV = "TUNNEL_TOKEN";
// cloudflared's settings for this install; passing it also keeps cloudflared from
// reading a ~/.cloudflared/config.yml left over from the old setup.
export const TUNNEL_CONFIG = join(DATA_DIR, "cloudflared.yml");

export const tunnelConfigText = port => `# Written by the GUI on each tunnel start.\nno-autoupdate: true\nurl: http://127.0.0.1:${port}\n`;
