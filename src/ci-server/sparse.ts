// SPDX-License-Identifier: MIT
/** The sparse checkout (knode shards): the host's skeleton tar, then every .uksparse line ("<size>\t<path>") made a
 * hole of that size with .ukref's mtime by ONE `knode --uk-sparse` process (knode is installed by the setup step before
 * this one). A busybox truncate + touch per file cost ~1.8 ms of guest fork+exec each (870 files: 1,862 ms). */
export const sparseCheckoutCmd = (root: string, key: string): string => {
	const up = root.slice(0, root.lastIndexOf("/")), base = root.slice(root.lastIndexOf("/") + 1);
	return `rm -rf ${root}; cd ${up} && wget -qO- http://192.0.2.80/ukdeps/${key} | tar xf - && /usr/local/bin/knode --uk-sparse .uksparse ${base}/ .ukref && cd ${root} || { echo checkout-failed; exit 98; }`;
};
