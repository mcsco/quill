// From a review of sync on change: moving a bookmark between two profiles on one Nextcloud account must not make
// their syncs collide on the account lock.
import { sleep } from "../driver.mjs";
import { nextcloudProfile, OK } from "../lib.mjs";
export default async function(t) {
 const [a]=await t.devices("A");
 const cloud=t.server.nextcloud;
 const left=await a.addFolder("Left"),right=await a.addFolder("Right");
 const l=cloud.addFolder("-1","Left"), r=cloud.addFolder("-1","Right");
 const id=await a.addBookmark(left,"Move","https://move.example/");
 for(const args of [["Left",left,l],["Right",right,r]]) {
  await a.saveProfile(nextcloudProfile(t,...args));
  t.equal(await a.sync(),OK,"initial "+args[0]);
 }
 const mark=t.server.requests.length;
 await a.eval(async(id,parentId)=>{await (globalThis.browser??chrome).bookmarks.move(id,{parentId});},id,right);
 await sleep(8500);
 const data=await a.storage();
 const result={locks:t.server.requests.slice(mark).filter(q=>q.path.endsWith("/lock")).map(q=>[q.method,q.status]),server:cloud.dump(),errors:data.profiles.map(p=>[p.name,data["state:"+p.id].error])};
 t.note(JSON.stringify(result));
 t.equal([cloud.dump(l).length,cloud.dump(r).length],[0,1],"move reached both server folders");
}
