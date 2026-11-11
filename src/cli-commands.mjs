// Command-line entry point. See the usage text below.

import { readMessages } from "./teams.mjs";
import { getAllChats, getUnreadChats, readChat } from "./monitor.mjs";
import { run, hardStop } from "./orchestrator.mjs";
import { loadConfig } from "./context.mjs";
import { startGui } from "./gui-server.mjs";

const [, , cmd, arg] = process.argv;

switch (cmd) {
  case "run":
    await run();
    break;
  case "stop": {
    const result = hardStop();
    console.log(result.killed ? `Monitor process ${result.pid} killed.` : `No live monitor killed (${result.reason}). Stop file left as fallback.`);
    break;
  }
  case "gui":
    startGui(await loadConfig());
    await new Promise(() => {}); // serve until killed
    break;
  case "chats":
    console.log((await getAllChats()).map(chat => chat.name).join("\n"));
    break;
  case "unread": {
    const unread = await getUnreadChats();
    console.log(unread.length ? unread.map(chat => `${chat.name}\t${chat.threadId || "?"}`).join("\n") : "(none unread)");
    break;
  }
  case "readchat":
    if (!arg) { console.error('Usage: bun src/cli.mjs readchat "Chat Name"'); process.exit(1); }
    console.log(JSON.stringify(await readChat(arg, 15), null, 2));
    break;
  case "read":
    console.log(JSON.stringify(await readMessages(arg ? Number(arg) : 15), null, 2));
    break;
  default:
    console.error(
      "Usage:\n" +
      "  bun src/cli.mjs run                start the monitor loop\n" +
      "  bun src/cli.mjs stop               kill a running monitor (break glass)\n" +
      "  bun src/cli.mjs gui                serve the dashboard and phone WebSocket\n" +
      "  bun src/cli.mjs chats              list all chats\n" +
      "  bun src/cli.mjs unread             list unread chats and their Teams IDs\n" +
      '  bun src/cli.mjs readchat "Name"    open a chat and print its recent messages\n' +
      "  bun src/cli.mjs read [n]           print the open chat's last n messages"
    );
    process.exit(1);
}
