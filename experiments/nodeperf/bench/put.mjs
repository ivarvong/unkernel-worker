// prints a cmds JSON that unpacks bench/ into /data/nb in the guest
import { execSync } from "node:child_process";
const N = new URL(".", import.meta.url).pathname;
const b64 = execSync(`cd ${N}bench && COPYFILE_DISABLE=1 tar cz --no-xattrs --exclude node_modules --exclude dist . | base64`).toString().replace(/\n/g, "");
const extra = process.argv.slice(2);
console.log(JSON.stringify({ cmds: [`sudo mkdir -p /data/nb && sudo chown $(id -u):$(id -g) /data/nb && echo ${b64} | base64 -d | tar xz -C /data/nb && ls /data/nb`, ...extra] }));
