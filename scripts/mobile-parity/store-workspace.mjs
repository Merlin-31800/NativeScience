// Read only the fixed showcase inputs. Never execute the reference project's scripts.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
const sha="460ba8e8a30d15bec8b2e6de4dd9a51be349ddf9";
const repo=resolve(import.meta.dirname,"../../../../reference/paseo");
const demo="assets/store-screenshots/demo/change/";
const client="packages/client/src/";
function source(file){
  return execFileSync("git",["show",sha+":"+file],{cwd:repo,encoding:"utf8",windowsHide:true,maxBuffer:8000000});
}
export async function storeWorkspace(write,changed){
  const replacements=[...source(demo+"apply.mjs").matchAll(/\x60([^\x60]+)\x60,\s*\x60([^\x60]+)\x60,/g)];
  if(replacements.length!==5)throw Error("unexpected demo patch");
  for(const [file,edits] of [[client+"daemon-client.ts",replacements.slice(0,4)],["CHANGELOG.md",replacements.slice(4)]]){
    let text=source(file);
    // Keep only the edited section of this long file in both revisions.
    // Full files over 256 KiB remain blocked by the production viewer.
    if(file==="CHANGELOG.md")text=text.split("\n").slice(0,40).join("\n")+"\n";
    if(changed)for(const pair of edits){
      const [before,after]=pair.slice(1).map(s=>s.replaceAll("\\n","\n"));
      if(!text.includes(before))throw Error("missing demo text in "+file);
      text=text.replace(before,()=>after);
    }
    await write(file,text);
  }
  if(changed)for(const file of ["reconnect-delay.ts","reconnect-delay.test.ts"])
    await write(client+"connection/"+file,source(demo+file));
}
