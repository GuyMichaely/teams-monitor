import "./smoke-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyRequest } from "../src/teams-auth.mjs";
import { createTeamsOps } from "../src/agent/teams-ops.mjs";

// Files go through OneDrive's own API with the SharePoint token Teams on the web uses; it never calls Graph.
assert.deepEqual(classifyRequest("https://contoso-my.sharepoint.com/_api/v2.1/favorites/followedListItems"),
  { service: "onedrive", base: "https://contoso-my.sharepoint.com" });
assert.equal(classifyRequest("https://graph.microsoft.com/v1.0/me"), null);

const ME = "8:orgid:00000000-0000-0000-0000-00000000000a";
const BOB = "8:orgid:00000000-0000-0000-0000-00000000000b";
const GROUP = "19:group@thread.v2";
const SITE = "https://contoso-my.sharepoint.com/personal/me_contoso_com";
const homeDir = mkdtempSync(join(tmpdir(), "agent-files-"));
mkdirSync(homeDir, { recursive: true });
writeFileSync(join(homeDir, "report.txt"), "hello");

const calls = [];
const uploaded = { id: "01ITEM", name: "report.txt", webUrl: `${SITE}/Documents/Microsoft%20Teams%20Chat%20Files/report.txt`,
  sharepointIds: { listId: "L", listItemUniqueId: "U", siteId: "S", siteUrl: SITE, webId: "W" }, parentReference: { driveId: "b!D" } };
const api = {
  async onedrive(method, path, options = {}) {
    calls.push({ method, path, body: options.body });
    if (method === "PUT") return { value: uploaded };
    if (method === "POST") return { value: { value: [] } };
    return new Response("file text", { status: 200, headers: { "content-type": "text/plain" } });
  },
  async sendMessage(chat, message) { calls.push({ send: chat, message }); return { id: "1700000000000" }; },
};
const files = JSON.stringify([{ itemid: "U", fileName: "report.txt", fileInfo: { itemId: "01ITEM" }, sharepointIds: { driveId: "b!D", siteUrl: SITE } }]);
const cache = async (kind, args) => {
  if (kind === "conversations") return [{ id: GROUP, members: [ME, BOB], people: [{ id: ME, name: "Me" }, { id: BOB, name: "Bob" }], topic: "Group", lastMessageTime: 1 }];
  if (kind === "message") return { id: args.id, creator: BOB, conversationId: GROUP, properties: { files: args.id === "2" ? files.replace(SITE, "https://evil.example.com/x") : files } };
  return null;
};
const ops = createTeamsOps({ api, auth: { me: () => ME }, cache, homeDir });

// Sending: upload to the Teams chat files folder, share with the other members only, attach.
const sent = await ops.sendMessage({ to: GROUP, text: "See attached", attachments: ["report.txt"] });
assert.deepEqual(sent.attachments, [{ id: "U", name: "report.txt" }]);
assert.equal(calls[0].method, "PUT");
assert.match(calls[0].path, /^\/_api\/v2\.0\/me\/drive\/root:\/Microsoft%20Teams%20Chat%20Files\/report\.txt:\/content\?@name\.conflictBehavior=rename/);
assert.deepEqual(calls[1], { method: "POST", path: "/_api/v2.0/me/drive/items/01ITEM/invite",
  body: { recipients: [{ objectId: "00000000-0000-0000-0000-00000000000b" }], roles: ["write"], requireSignIn: true, sendInvitation: false } });
const attached = JSON.parse(calls[2].message.properties.files);
assert.equal(attached[0]["@type"], "http://schema.skype.com/File");
assert.deepEqual(attached[0].sharepointIds, { driveId: "b!D", listId: "L", listItemUniqueId: "U", siteId: "S", siteUrl: SITE, webId: "W" });
assert.equal(attached[0].baseUrl, SITE + "/");

// Reading: the file's own SharePoint site, never another host.
calls.length = 0;
const read = await ops.readAttachment({ chat: GROUP, message: "1", file: "report.txt" });
assert.equal(read.text, "file text");
assert.equal(calls[0].path, "https://contoso-my.sharepoint.com/_api/v2.0/drives/b!D/items/01ITEM/content");
await assert.rejects(ops.readAttachment({ chat: GROUP, message: "2", file: "report.txt" }), /no OneDrive or SharePoint location/);

console.log("smoke-agent-files: ok");
