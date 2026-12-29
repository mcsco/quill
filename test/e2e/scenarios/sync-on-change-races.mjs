// From a review of sync on change: an edit during a slow upload is sent afterwards, switching to receive-only
// cancels a waiting sync, and Sync now leaves no second sync behind.
import { sleep, until } from "../driver.mjs";
export default async function(t) {
  const [a,b,c] = await t.devices("A","B","C");
  const folders = {};
  const path = d => "/dav/"+d.name+".json";
  const remote = d => JSON.parse(t.server.get(path(d))).bookmarks.map(b=>b.title);
  const local = async d => (await d.bookmarks(folders[d.name])).map(b=>b.title);
  const add = (d,title) => d.addBookmark(folders[d.name],title,"https://"+title+".example/");
  for(const d of [a,b,c]) {
    const folder = folders[d.name] = await d.addFolder("Synced");
    await add(d,"original");
    await d.saveProfile({name:"Sync",folder,interval:1440,url:t.server.origin+path(d)});
  }
  let putBegan = false;
  let release;
  const gate = new Promise(resolve=>{release=resolve});
  t.server.intercept=async(req,url)=>{
    if(req.method==="PUT" && url.pathname===path(a)) {putBegan=true;await gate;}
  };
  const first=a.sync();
  await until(()=>putBegan,"first PUT");
  await add(a,"during");
  await sleep(500);
  release();
  t.equal(await first,"Sync complete.","A: delayed PUT succeeded");
  t.equal(await b.sync(),"Sync complete.","B: initial sync");
  await add(b,"beforepull");
  await sleep(300);
  const page=await b.settings();
  await page.select('[name="direction"]',"pull");
  await page.click('#profile-form button[type="submit"]');
  t.equal(await b.status("Profile saved."),"Profile saved.","B: saved receive-only");
  t.note("B after save "+JSON.stringify(await local(b)));
  await add(c,"manual");
  await sleep(300);
  t.equal(await c.sync(),"Sync complete.","C: manual sync after bookmark edit");
  const count=t.server.requests.length;
  await sleep(7500);
  for(const d of [a,b,c]){
    const requests=t.server.requests.slice(count).filter(x=>x.path===path(d)).map(x=>[x.method,x.status]);
    t.note(JSON.stringify({device:d.name,local:await local(d),remote:remote(d),requests}));
  }
  t.equal([remote(a).includes("during"), (await local(b)).includes("beforepull"), t.server.count("GET",path(c))],[true,true,1],"late edit published, pull does not auto-delete, manual sync consumes timer");
}
