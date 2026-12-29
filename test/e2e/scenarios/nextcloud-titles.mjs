// Nextcloud keeps one title per URL: a new copy takes the established title, a rename of an existing copy wins.
import { OK, mutations, nextcloudProfile } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const cloud = t.server.nextcloud;
  const url = "https://titled.example/";
  const tree = title => [{ title: "Left", children: [{ title, url }] }, { title: "Right", children: [{ title, url }] }];
  const settled = async (folder, remote, expected, what) => {
    t.equal(await a.bookmarks(folder), expected, `${what}: browser copies`);
    t.equal(cloud.dump(remote), expected, `${what}: server`);
    const from = t.server.requests.length;
    t.equal(await a.sync(), OK, `${what}: another sync completes`);
    t.equal(mutations(t, from), [], `${what}: another sync makes no mutating request`);
    t.ok(t.server.requests.length > from, `${what}: that sync did reach the server`);
  };

  const remote = cloud.addFolder("-1", "Quill");
  const folder = await a.addFolder("Titles");
  // The new copy goes into the first folder, so folder order alone cannot pick the right title.
  const left = await a.addFolder("Left", folder);
  const right = await a.addFolder("Right", folder);
  const original = await a.addBookmark(right, "Original", url);
  await a.saveProfile(nextcloudProfile(t, "Titles", folder, remote));
  t.equal(await a.sync(), OK, "first sync");
  await a.addBookmark(left, "Page default", url);
  await t.bookmarksShot(a, left, "left-new-copy-before-sync");
  t.equal(await a.sync(), OK, "sync with the new copy");
  await t.bookmarksShot(a, left, "left-new-copy-after-sync");
  await t.bookmarksShot(a, right, "right-original-after-sync");
  await settled(folder, remote, tree("Original"), "new copy");

  await a.updateBookmark(original, { title: "Renamed" });
  t.equal(await a.sync(), OK, "sync with the rename");
  await t.bookmarksShot(a, left, "left-after-rename-of-right");
  await settled(folder, remote, tree("Renamed"), "rename");
  await t.shot(await a.settings(), "settings-after-rename");

  // First sync of a profile whose server already has a title that one browser copy matches.
  const other = "https://first.example/";
  const remote2 = cloud.addFolder("-1", "Second");
  cloud.addBookmark(other, "Server title", [cloud.addFolder(remote2, "Right")]);
  const folder2 = await a.addFolder("First sync");
  await a.addBookmark(await a.addFolder("Left", folder2), "Page default", other);
  await a.addBookmark(await a.addFolder("Right", folder2), "Server title", other);
  await a.saveProfile(nextcloudProfile(t, "First sync", folder2, remote2));
  t.equal(await a.sync(), OK, "first sync of the second profile");
  const both = nodes => nodes.map(node => [node.title, node.children.map(item => item.title)])
    .sort(([x], [y]) => x < y ? -1 : 1);
  const expected = [["Left", ["Server title"]], ["Right", ["Server title"]]];
  t.equal(both(await a.bookmarks(folder2)), expected, "first sync: both browser copies take the server title");
  t.equal(both(cloud.dump(remote2)), expected, "first sync: the server title is unchanged");

  // A send-only profile leaves the title of a bookmark elsewhere in the account alone until the browser bookmark is renamed.
  const shared = "https://shared.example/";
  const outside = cloud.addFolder("-1", "Outside");
  cloud.addBookmark(shared, "Outside title", [outside]);
  const remote3 = cloud.addFolder("-1", "Third");
  const folder3 = await a.addFolder("Send only");
  const sent = await a.addBookmark(folder3, "Browser title", shared);
  await a.saveProfile({ ...nextcloudProfile(t, "Send only", folder3, remote3), direction: "push" });
  for (const what of ["first", "second"]) {
    const from = t.server.requests.length;
    t.equal(await a.sync(), OK, `send only: ${what} sync`);
    t.equal([cloud.dump(outside), cloud.dump(remote3)], [[{ title: "Outside title", url: shared }], [{ title: "Outside title", url: shared }]],
      `send only: the ${what} sync keeps the server title`);
    t.equal(await a.bookmarks(folder3), [{ title: "Browser title", url: shared }], `send only: the ${what} sync keeps the browser title`);
    if (what === "second") t.equal(mutations(t, from), [], "send only: the second sync makes no mutating request");
  }
  await a.updateBookmark(sent, { title: "Edited" });
  t.equal(await a.sync(), OK, "send only: sync with the rename");
  t.equal(cloud.dump(outside), [{ title: "Edited", url: shared }], "send only: a later rename is sent");
}
