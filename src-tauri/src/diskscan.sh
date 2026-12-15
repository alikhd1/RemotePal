# Disk usage scan, piped to `sh -s -- ROOT MAXDEPTH TAG` by diskusage.rs.
#
# `du -akx` walks ROOT once (one filesystem, every file and folder) and
# awk folds that stream into a small summary on the server, so only a few
# hundred KB cross the wire however many files there are:
#   M  fs_total_kb  fs_used_kb  fs_avail_kb  mountpoint
#   T  total_kb
#   D  kb  path            folders worth drawing (adaptive size floor)
#   F  kb  path            the biggest files
#   E  ext  kb  count      totals per file extension
#   S  kind  kb  path      cleanup candidates (build leftovers, caches...)
#   X  n                   du errors (mostly permission denied)
# and while scanning, on stderr:
#   P  kb                  file KB counted so far (every 5000 entries)
# Only POSIX sh + mawk-compatible awk (the Ubuntu default awk is mawk), and
# it travels base64-encoded, so quoting is never an issue.
#
# TAG is only there so a cancel can find this shell with pgrep -f and
# signal its whole process group, du included.

R=$(printf %s "$1" | sed "s#/*\$##")
[ -z "$R" ] && R=/
MAXDEPTH=${2:-12}
[ -d "$R" ] || { printf "E\tnot a directory: %s\n" "$R"; exit 2; }

# also on stderr, which streams while the scan runs: with P below it
# gives the app a progress bar and a time estimate
M=$(df -kP "$R" 2>/dev/null | awk "NR==2{printf \"M\t%s\t%s\t%s\t%s\", \$2, \$3, \$4, \$6}")
[ -n "$M" ] && { printf "%s\n" "$M"; printf "%s\n" "$M" >&2; }

( du -akx -- "$R" 2>&1 >&3 | wc -l | awk "{print \"X\t\" \$1}" >&3 ) 3>&1 |
awk -v R="$R" -v MAXDEPTH="$MAXDEPTH" "$(cat <<"AWK"
BEGIN {
  dthr = 1024; fthr = 10240; nd = 0; nf = 0; ns = 0
  MAXD = 4000; MAXF = 1200
  rl = (R == "/") ? 0 : length(R)
  rotkb = 0; rotn = 0; pyckb = 0; pycn = 0; total = 0
}
function compact_dirs(   i, j) {
  dthr *= 2; j = 0
  for (i = 1; i <= nd; i++) if (dsz[i] >= dthr) { j++; dsz[j] = dsz[i]; dp[j] = dp[i] }
  for (i = j + 1; i <= nd; i++) { delete dsz[i]; delete dp[i] }
  nd = j
}
function compact_files(   i, j) {
  fthr *= 2; j = 0
  for (i = 1; i <= nf; i++) if (fsz[i] >= fthr) { j++; fsz[j] = fsz[i]; fp[j] = fp[i] }
  for (i = j + 1; i <= nf; i++) { delete fsz[i]; delete fp[i] }
  nf = j
}
function cand(kind, kb, p) {
  if (kb < 10240) return
  ns++; sk[ns] = kind; ss[ns] = kb; sp[ns] = p
}
$1 == "X" && NF == 2 && index($0, "/") == 0 { errs = $2; next }
{
  tab = index($0, "\t"); if (tab == 0) next
  if (++seen % 5000 == 0) { printf "P\t%.0f\n", donekb > "/dev/stderr"; fflush("/dev/stderr") }
  kb = substr($0, 1, tab - 1) + 0
  p = substr($0, tab + 1)
  name = p; sub(/.*\//, "", name)
  par = p; sub(/\/[^\/]*$/, "", par); if (par == "") par = "/"
  if (p != R) isdir[par] = 1
  if (p == R) total = kb

  if (p in isdir) {
    # du prints a folder after everything inside it, so by now its
    # children have marked it; forget it so the set stays small
    delete isdir[p]
    rel = substr(p, rl + 1); depth = gsub(/\//, "/", rel)
    if (depth <= MAXDEPTH + 0 && kb >= dthr) {
      nd++; dsz[nd] = kb; dp[nd] = p
      if (nd > MAXD) compact_dirs()
    }
    if (name == "node_modules") {
      if (index(substr(p, 1, length(p) - 12), "/node_modules") == 0) cand("node_modules", kb, p)
    } else if (name == "__pycache__") { pyckb += kb; pycn++ }
    else if ((name == ".venv" || name == "venv" || name == "env") && (p in venv)) cand("venv", kb, p)
    else if (name == "target") { tn++; tk[tn] = kb; tp[tn] = p; tpar[tn] = par }
    else if (name == ".next" || name == ".nuxt" || name == ".gradle" || name == ".pytest_cache" || name == ".mypy_cache" || name == ".tox" || name == ".parcel-cache" || name == ".turbo" || name == ".angular") cand("build-cache", kb, p)
    else if (name == ".cache" && par ~ /^\/(root|home\/[^\/]+)$/) cand("user-cache", kb, p)
    else if (p ~ /\/\.npm\/_cacache$/ || p ~ /\/\.local\/share\/pnpm\/store$/ || p ~ /\/\.cargo\/registry$/ || p ~ /\/go\/pkg\/mod$/ || p ~ /\/\.m2\/repository$/) cand("pkg-cache", kb, p)
    else if (p ~ /\/\.local\/share\/Trash$/) cand("trash", kb, p)
    else if (p == "/var/cache/apt/archives") cand("apt", kb, p)
    else if (p == "/var/log/journal") cand("journal", kb, p)
    else if (p == "/var/lib/docker") cand("docker", kb, p)
    else if (p == "/var/crash") cand("crash", kb, p)
    else if (p == "/var/lib/snapd/cache") cand("snap-cache", kb, p)
    else if (p == "/tmp" || p == "/var/tmp") cand("tmp", kb, p)
    next
  }

  # a file (or an empty folder, which costs nothing either way)
  donekb += kb
  if (name == "Cargo.toml") cargo[par] = 1
  else if (name == "pyvenv.cfg") venv[par] = 1
  if (p ~ /^\/var\/log\// && name ~ /(\.[0-9]+|\.gz|\.xz|\.bz2|\.zst|\.old)$/) { rotkb += kb; rotn++ }
  if (name ~ /^core(\.[0-9]+)?$/) cand("core", kb, p)

  e = tolower(name)
  if (e ~ /\.log(\.[0-9]+)?(\.(gz|xz|bz2|zst))?$/) e = "log"
  else if (e ~ /\.so(\.[0-9]+)+$/) e = "so"
  else if (e ~ /^\.[^.]*$/ || e !~ /\.[a-z0-9_+-]+$/) e = ""
  else { sub(/.*\./, "", e); if (length(e) > 10) e = ""; else if (e ~ /^[0-9]+$/) e = "#" }
  ek[e] += kb; en[e]++

  if (kb >= fthr) {
    nf++; fsz[nf] = kb; fp[nf] = p
    if (nf > MAXF) compact_files()
  }
}
END {
  printf "T\t%.0f\n", total
  for (i = 1; i <= nd; i++) if (dsz[i] >= dthr) printf "D\t%.0f\t%s\n", dsz[i], dp[i]
  for (i = 1; i <= nf; i++) if (fsz[i] >= fthr) printf "F\t%.0f\t%s\n", fsz[i], fp[i]
  for (e in ek) printf "E\t%s\t%.0f\t%.0f\n", e, ek[e], en[e]
  for (i = 1; i <= ns; i++) printf "S\t%s\t%.0f\t%s\n", sk[i], ss[i], sp[i]
  for (i = 1; i <= tn; i++) if ((tpar[i] in cargo) && tk[i] >= 10240) printf "S\trust-target\t%.0f\t%s\n", tk[i], tp[i]
  if (rotkb >= 10240) printf "S\trotated-logs\t%.0f\t/var/log\n", rotkb
  if (pyckb >= 10240) printf "S\tpycache\t%.0f\t%s\n", pyckb, R
  printf "X\t%.0f\n", errs
}
AWK
)"
