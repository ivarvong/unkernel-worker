# pack.py: the WordPress files the front end needs (php, json, html, css without a .min twin except theme style.css, txt, crt,
# dot files and the SQLite DB) as one uncompressed ustar, for a Worker Data module.
import os, sys, tarfile
root, out = sys.argv[1], sys.argv[2]
keep_ext = {'.php', '.json', '.html', '.css', '.txt', '.crt', '.sqlite', '.htaccess'}
n = size = 0
with tarfile.open(out, 'w', format=tarfile.USTAR_FORMAT) as t:
    for d, dirs, files in os.walk(root):
        dirs.sort()
        for f in sorted(files):
            p = os.path.join(d, f); rel = os.path.relpath(p, root)
            ext = os.path.splitext(f)[1] if not f.startswith('.') or f.count('.') > 1 else f
            if f == 'oc.php': continue
            if rel in ('wp-includes/js/wp-emoji-loader.min.js',): pass  # inlined into every page
            elif ext not in keep_ext and not f.startswith('.ht'): continue
            if f.endswith('.css') and not f.endswith('.min.css') and f != 'style.css' and os.path.exists(p[:-4] + '.min.css'): continue
            t.add(p, arcname='www/' + rel, recursive=False); n += 1; size += os.path.getsize(p)
print(n, 'files', size, 'bytes')
