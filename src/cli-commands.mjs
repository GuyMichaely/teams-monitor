// Command-line entry point. See the usage text below.

import { createTeamsIO, readTeamsCache } from "./monitor.mjs";
import { monitorMessage } from "./teams-messages.mjs";
import { run, hardStop } from "./orchestrator.mjs";
import { loadConfig } from "./context.mjs";
import { startGui } from "./gui-server.mjs";

const [, , cmd, arg, count] = process.argv;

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
    console.log((await readTeamsCache()).chats.map(chat => `${chat.name}\t${chat.threadId}`).join("\n"));
    process.exit(0);
  case "unread": {
    const io = createTeamsIO();
    const unread = (await io.changed(Date.now() - 7 * 86_400_000)).filter(chat => chat.unread);
    console.log(unread.length ? unread.map(chat => `${chat.name}\t${chat.threadId}`).join("\n") : "(no unread chats updated this week)");
    process.exit(0);
  }
  case "readchat": {
    if (!arg) { console.error('Usage: bun src/cli.mjs readchat "<chat ID>" [n]'); process.exit(1); }
    const io = createTeamsIO();
    const { messages } = await io.api.messagesPage(arg, { pageSize: Number(count) || 15 });
    console.log(JSON.stringify(messages.reverse().map(monitorMessage).filter(Boolean), null, 2));
    process.exit(0);
  }
  default:
    console.error(
      "Usage:\n" +
      "  bun src/cli.mjs run                   start the monitor loop\n" +
      "  bun src/cli.mjs stop                  kill a running monitor (break glass)\n" +
      "  bun src/cli.mjs gui                   serve the dashboard and phone WebSocket\n" +
      "  bun src/cli.mjs chats                 list chats from Teams' cache, with their IDs\n" +
      "  bun src/cli.mjs unread                list unread chats updated this week\n" +
      '  bun src/cli.mjs readchat "<ID>" [n]   print a chat\'s last n messages as the monitor reads them'
    );
    process.exit(1);
}
