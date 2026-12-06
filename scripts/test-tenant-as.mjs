// Act as a test-tenant user through the Teams sign-in of their isolated browser
// (scripts/test-tenant-browser.ps1), with the same Teams calls agent mode uses.
//
//   bun scripts/test-tenant-as.mjs <user> whoami
//   bun scripts/test-tenant-as.mjs <user> chats
//   bun scripts/test-tenant-as.mjs <user> dm <other> <text>
//   bun scripts/test-tenant-as.mjs <user> group <topic> <other,other,...>
//   bun scripts/test-tenant-as.mjs <user> send <chatId> <text>       (@alice, @bob, @userb become mentions)
//   bun scripts/test-tenant-as.mjs <user> history <chatId> [pageSize]
//   bun scripts/test-tenant-as.mjs <user> add|remove <chatId> <other>
//   bun scripts/test-tenant-as.mjs <user> rename <chatId> <topic>
//   bun scripts/test-tenant-as.mjs <user> delete <chatId> <messageId>
//
// Users and their browsers are in USERS below (test-home/accounts.txt has the details).
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
process.env.TEAMS_MONITOR_HOME ||= join(root, 'test-home');

export const USERS = {
  userb: { oid: '10dc501f-e454-4f24-9ba5-08673bc861dc', name: 'guy michaely', port: 9230 },
  alice: { oid: 'add172f9-2922-4d21-9533-086f0318e1c8', name: 'Alice Cohen', port: 9231 },
  bob: { oid: 'a422084f-c628-4030-a1ff-f8d7d23060f4', name: 'Snow, Bob R (QA)', port: 9232 },
};
const mri = name => {
  const user = USERS[name];
  if (!user) throw new Error(`unknown test user ${name} (${Object.keys(USERS).join(', ')})`);
  return `8:orgid:${user.oid}`;
};

const [who, command, ...args] = process.argv.slice(2);
const user = USERS[who];
if (!user || !command) { console.error('usage: bun scripts/test-tenant-as.mjs <user> <command> [args]'); process.exit(2); }

const { createTeamsAuth } = await import('../src/teams-auth.mjs');
const { createTeamsApi } = await import('../src/teams-api.mjs');
const { composeMessage } = await import('../src/agent/format.mjs');
const auth = createTeamsAuth({ port: user.port, file: join(process.env.TEAMS_MONITOR_HOME, 'data', `tokens-${who}.json`) });
auth.start();
const api = createTeamsApi({ auth });
const me = mri(who);

// "@alice" etc. become <@id> mentions for composeMessage.
const people = new Map(Object.keys(USERS).map(name => [mri(name), USERS[name].name]));
function compose(text) {
  const source = text.replace(/@(userb|alice|bob)\b/g, (_, name) => `<@${mri(name)}>`);
  const result = composeMessage(source, { people, plainAt: true });
  if (!result.ok) throw new Error(result.errors.join(' '));
  return { content: result.html, properties: { mentions: JSON.stringify(result.mentions) } };
}
const send = async (chatId, text) => {
  const sent = await api.sendMessage(chatId, { ...compose(text), from: me, displayName: user.name });
  console.log(JSON.stringify({ chatId, messageId: sent.id }));
};

try {
  switch (command) {
    case 'whoami': console.log(me, auth.status()); break;
    case 'chats': {
      const { value } = await api.request('chatsvc', 'GET', '/v1/users/ME/conversations?view=msnp24Equivalent&pageSize=50');
      for (const c of value?.conversations || []) console.log(c.id, '|', c.threadProperties?.topic || '', '|', c.lastMessage?.imdisplayname || '', (c.lastMessage?.content || '').replace(/<[^>]+>/g, '').slice(0, 60));
      break;
    }
    case 'dm': {
      const [other, ...text] = args;
      const ids = [me, mri(other)].map(id => id.replace(/^8:orgid:/, '')).sort();
      // A one-on-one chat's ID is fixed by its two members; creating it again returns the same chat.
      const chatId = await api.createThread([{ id: me, role: 'Admin' }, { id: mri(other), role: 'Admin' }], { threadType: 'chat', fixedRoster: true, uniquerosterthread: true })
        .catch(() => `19:${ids[0]}_${ids[1]}@unq.gbl.spaces`);
      await send(chatId, text.join(' '));
      break;
    }
    case 'group': {
      const [topic, others] = args;
      const members = [me, ...others.split(',').map(mri)].map(id => ({ id, role: 'Admin' }));
      console.log(await api.createThread(members, { threadType: 'chat', topic }));
      break;
    }
    case 'send': await send(args[0], args.slice(1).join(' ')); break;
    case 'history': {
      const page = await api.messagesPage(args[0], { pageSize: Number(args[1]) || 20 });
      for (const m of page.messages) console.log(m.id, m.messagetype, m.imdisplayname || m.from, '|', (m.content || '').replace(/<[^>]+>/g, '').slice(0, 80), m.properties?.mentions ? '| mentions ' + m.properties.mentions : '');
      console.log('older:', page.older);
      break;
    }
    case 'add': await api.addMembers(args[0], [{ id: mri(args[1]), role: 'Admin' }]); console.log('added'); break;
    case 'remove': await api.removeMember(args[0], mri(args[1])); console.log('removed'); break;
    case 'rename': await api.setThreadProperty(args[0], 'topic', args.slice(1).join(' ')); console.log('renamed'); break;
    case 'delete': await api.deleteMessage(args[0], args[1]); console.log('deleted'); break;
    default: throw new Error(`unknown command ${command}`);
  }
} finally { auth.stop(); }
process.exit(0);
