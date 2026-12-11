#!/usr/bin/env bash
# Builds one firmware with the official ImmortalWrt ImageBuilder and publishes it
# as a release of the repository it runs in. Run by the fwgen workflow, one
# subcommand per step: prepare, manifest, image, publish.
#
# The request is read from the workflow_dispatch event, never from the
# environment: step logs print environment variables, and the request can carry
# passwords (in the first-boot script).
#
# To try it on your own machine, give it the request as a file and keep it from
# publishing:
#   export FWGEN_WORK=/tmp/fwgen-gh FWGEN_REQUEST_FILE=request.json \
#          FWGEN_REQUEST_ID=0123456789abcdef FWGEN_DRY_RUN=1
#   for step in prepare manifest image publish; do bash build.sh $step; done
set -euo pipefail

UPSTREAM=https://downloads.immortalwrt.org
WORK=${FWGEN_WORK:-${RUNNER_TEMP:-/tmp}/fwgen}
REQUEST=$WORK/request.json
IB=$WORK/ib
OUT=$WORK/out
FILES=$WORK/files

# ImmortalWrt's usign public keys: 24.10, 25.12, snapshots.
KEYS='RWQ/2QEfNAtQ3csOLH+4IytQyH3e+wOAn0rLo0iTGG5f7FTw/hfzfwVM
RWRGejXBTX+8XLYq8lHqqiiqkeAmXhfP0JxEleqViajPTJ8d/PVqQsDT
RWSOrVQgxABbDRrln8TtawCuHdpsk60tVVmpx1bNcAou1MGhIZZ2ueW6'

# Shown on the run page and returned to the site as the reason of a failure.
fail() {
  local message=$*
  message=${message//'%'/'%25'}
  message=${message//$'\r'/'%0D'}
  message=${message//$'\n'/'%0A'}
  echo "::error title=fwgen::$message"
  exit 1
}

field() { jq -r "$1 // empty" "$REQUEST"; }

hex() { od -An -v -tx1 | tr -d ' \n'; }
unhex() { perl -e 'print pack("H*", $ARGV[0])' "$1"; }

# verify_signature <file> <usign signature>: true when one of KEYS signed the file.
verify_signature() {
  local file=$1 sig keyid key hexkey
  sig=$(sed -n 2p "$2" | base64 -d | hex)
  [ "${#sig}" -eq 148 ] || return 1
  keyid=${sig:4:16}
  while read -r key; do
    hexkey=$(printf %s "$key" | base64 -d | hex)
    [ "${hexkey:4:16}" = "$keyid" ] || continue
    # An Ed25519 public key in the form openssl reads.
    unhex "302a300506032b6570032100${hexkey:20:64}" > "$WORK/key.der"
    unhex "${sig:20:128}" > "$WORK/sig.bin"
    openssl pkeyutl -verify -pubin -keyform DER -inkey "$WORK/key.der" -rawin -in "$file" \
      -sigfile "$WORK/sig.bin" > /dev/null 2>&1 && return 0
  done <<< "$KEYS"
  return 1
}

load_request() {
  VERSION=$(field .version)
  TARGET=$(field .target)
  PROFILE=$(field .profile)
  ROOTFS=$(field .rootfs_size_mb)
  PACKAGES=$(jq -r '(.packages // []) | join(" ")' "$REQUEST")
}

cmd_prepare() {
  mkdir -p "$WORK"
  if [ -n "${FWGEN_REQUEST_FILE:-}" ]; then
    cp "$FWGEN_REQUEST_FILE" "$REQUEST"
  else
    jq -er '.inputs.request' "$GITHUB_EVENT_PATH" > "$REQUEST" || fail "The run has no build request"
  fi
  jq -e 'type == "object"' "$REQUEST" > /dev/null || fail "The build request is not valid JSON"
  [[ ${FWGEN_REQUEST_ID:-} =~ ^[0-9a-f]{16}$ ]] || fail "Invalid build identifier"
  load_request

  [[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || $VERSION =~ ^([0-9]+\.[0-9]+-)?SNAPSHOT$ ]] || fail "Invalid version"
  [[ $TARGET =~ ^[a-z0-9_]+/[a-z0-9_]+$ ]] || fail "Invalid target"
  [[ $PROFILE =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || fail "Invalid profile"
  [[ -z $ROOTFS || $ROOTFS =~ ^[1-9][0-9]{0,4}$ ]] || fail "Invalid root partition size"
  jq -e '(.packages // []) | all(type == "string" and test("^-?[A-Za-z0-9][A-Za-z0-9._+-]*$"))' \
    "$REQUEST" > /dev/null || fail "Invalid package name"

  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    sudo apt-get update -qq
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      bzip2 cpio curl diffutils file findutils g++ gawk gcc genisoimage gettext git gzip jq libc6-dev \
      libncurses-dev libssl-dev make openssl patch perl python3 python3-setuptools qemu-utils \
      rsync tar unzip util-linux wget xsltproc xz-utils zlib1g-dev zstd > /dev/null
  fi

  local path base name sum
  if [ "$VERSION" = SNAPSHOT ]; then path=snapshots; else path=releases/$VERSION; fi
  base=$UPSTREAM/$path/targets/$TARGET
  echo "Fetching $base"
  curl -fsSL --retry 3 -o "$WORK/sha256sums" "$base/sha256sums" ||
    fail "ImmortalWrt $VERSION has no builds for $TARGET"
  curl -fsSL --retry 3 -o "$WORK/sha256sums.sig" "$base/sha256sums.sig" ||
    fail "The checksum list of $VERSION $TARGET is not signed"
  verify_signature "$WORK/sha256sums" "$WORK/sha256sums.sig" ||
    fail "The checksum list of $VERSION $TARGET is not signed by a known ImmortalWrt key"

  name=$(awk '{ file = $2; sub(/^\*/, "", file)
    if (file ~ /^immortalwrt-imagebuilder-[A-Za-z0-9._+-]+\.tar\.(zst|xz)$/) { print file; exit } }' "$WORK/sha256sums")
  [ -n "$name" ] || fail "$VERSION $TARGET has no ImageBuilder"
  sum=$(awk -v name="$name" '{ file = $2; sub(/^\*/, "", file); if (file == name) print $1 }' "$WORK/sha256sums")
  echo "Downloading $name"
  curl -fSL --retry 3 -o "$WORK/$name" "$base/$name"
  echo "$sum  $WORK/$name" | sha256sum -c - > /dev/null || fail "The ImageBuilder download does not match its checksum"

  rm -rf "$IB" "$OUT" "$FILES"
  mkdir -p "$IB" "$OUT"
  tar -xf "$WORK/$name" -C "$IB" --strip-components=1
  rm -f "$WORK/$name"

  # Narrow the image kinds to the ones asked for. Symbols are only ever switched
  # off, and never all of a group the firmware cannot do without.
  python3 - "$REQUEST" "$IB/.config" <<'PY'
import json, re, sys

request = json.load(open(sys.argv[1]))
image = request.get("image") or {}
path = sys.argv[2]
lines = open(path).read().split("\n")
enabled = {m.group(1) for m in (re.match(r"^(CONFIG_[A-Za-z0-9_]+)=y$", l) for l in lines) if m}
groups = [
    ("filesystems", True, {"squashfs": "CONFIG_TARGET_ROOTFS_SQUASHFS", "ext4": "CONFIG_TARGET_ROOTFS_EXT4FS",
                           "targz": "CONFIG_TARGET_ROOTFS_TARGZ"}),
    ("boot", True, {"bios": "CONFIG_GRUB_IMAGES", "efi": "CONFIG_GRUB_EFI_IMAGES"}),
    ("formats", False, {"qcow2": "CONFIG_QCOW2_IMAGES", "vdi": "CONFIG_VDI_IMAGES", "vmdk": "CONFIG_VMDK_IMAGES",
                        "vhdx": "CONFIG_VHDX_IMAGES", "iso": "CONFIG_ISO_IMAGES"}),
]
disable = set()
for key, keep_some, symbols in groups:
    selected = image.get(key)
    if not isinstance(selected, list):
        continue
    available = [(name, sym) for name, sym in symbols.items() if sym in enabled]
    dropped = [sym for name, sym in available if name not in selected]
    if keep_some and len(dropped) == len(available):
        continue
    disable.update(dropped)
if disable:
    def rewrite(line):
        m = re.match(r"^(CONFIG_[A-Za-z0-9_]+)=y$", line)
        return "# %s is not set" % m.group(1) if m and m.group(1) in disable else line
    open(path, "w").write("\n".join(rewrite(l) for l in lines))
PY

  if [ -n "$(field .defaults)" ]; then
    mkdir -p "$FILES/etc/uci-defaults"
    jq -j '.defaults' "$REQUEST" > "$FILES/etc/uci-defaults/99-fwgen-defaults"
    chmod 755 "$FILES/etc/uci-defaults/99-fwgen-defaults"
  fi
  echo "ImageBuilder ready"
}

# The lines of make's output that explain a failure.
explain() {
  local log=$1 fallback=$2 reason
  reason=$(grep -E -A 20 '^ERROR: unable to select packages' "$log" | grep -E '^(ERROR|  )' | head -n 20 || true)
  [ -n "$reason" ] || reason=$(grep -E "Unknown package '|Cannot install package|cannot find dependency|is too big" "$log" |
    sort -u | head -n 20 || true)
  [ -n "$reason" ] || reason=$(grep -E '(\*\*\*|ERROR:|Error )' "$log" | tail -n 10 || true)
  fail "$fallback"$'\n'"$reason"
}

cmd_manifest() {
  load_request
  if ! make -C "$IB" manifest PROFILE="$PROFILE" PACKAGES="$PACKAGES" > "$WORK/manifest.txt" 2> "$WORK/manifest.log"; then
    cat "$WORK/manifest.log" >&2
    explain "$WORK/manifest.log" "The package selection could not be resolved"
  fi
  echo "$(wc -l < "$WORK/manifest.txt") packages"
}

cmd_image() {
  load_request
  local args=(image PROFILE="$PROFILE" PACKAGES="$PACKAGES" BIN_DIR="$OUT")
  [ -d "$FILES" ] && args+=(FILES="$FILES")
  [ -n "$ROOTFS" ] && args+=(ROOTFS_PARTSIZE="$ROOTFS")
  make -C "$IB" "${args[@]}" 2>&1 | tee "$WORK/image.log" || explain "$WORK/image.log" "The image build failed"
}

cmd_publish() {
  load_request
  [ -f "$OUT/profiles.json" ] || fail "The build finished but produced no images for this profile"
  local id=${FWGEN_REQUEST_ID:?} tag run_url
  tag=fwgen-$id
  run_url=${GITHUB_SERVER_URL:-}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}

  # What the site shows on its result page, carried in the release notes.
  python3 - "$REQUEST" "$OUT" "$WORK/manifest.txt" "$run_url" > "$WORK/result.json" <<'PY'
import datetime, json, os, re, sys

request = json.load(open(sys.argv[1]))
out = sys.argv[2]
produced = json.load(open(os.path.join(out, "profiles.json")))
built = (produced.get("profiles") or {}).get(request["profile"]) or {}
images = []
for image in built.get("images") or []:
    name = image.get("name")
    path = os.path.join(out, name) if isinstance(name, str) and os.path.basename(name) == name else None
    if not path or os.path.islink(path) or not os.path.isfile(path):
        continue
    images.append({"name": name, "type": str(image.get("type") or ""), "filesystem": image.get("filesystem"),
                   "sha256": image.get("sha256"), "size": os.path.getsize(path)})
manifest = {}
for line in open(sys.argv[3]):
    m = re.match(r"^(\S+) - (\S+)$", line.strip())
    if m:
        manifest[m.group(1)] = m.group(2)
json.dump({
    "build_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "id": request["profile"],
    "target": produced.get("target") or request["target"],
    "version_number": produced.get("version_number") or request["version"],
    "version_code": produced.get("version_code") or "",
    "titles": built.get("titles") or [],
    "images": images,
    "manifest": manifest,
    "log_url": sys.argv[4],
}, sys.stdout)
PY
  [ "$(jq '.images | length' "$WORK/result.json")" -gt 0 ] ||
    fail "The build finished but produced no images for this profile"

  {
    echo "ImmortalWrt $(jq -r .version_number "$WORK/result.json") for \`$PROFILE\` ($TARGET)."
    echo
    echo "<!-- fwgen-result $(base64 -w 0 "$WORK/result.json") -->"
  } > "$WORK/notes.md"

  local assets=()
  while IFS= read -r -d '' file; do assets+=("$file"); done < <(find "$OUT" -maxdepth 1 -type f -print0)
  if [ -n "${FWGEN_DRY_RUN:-}" ]; then
    echo "Would publish $tag with ${#assets[@]} files"
    return
  fi
  # Never the repository's "Latest release": the repository may have releases of its own.
  gh release create "$tag" --latest=false --title "$PROFILE $VERSION ($id)" --notes-file "$WORK/notes.md" "${assets[@]}"

  # Keep the ten newest builds. Only tags of the exact form this script creates count,
  # so that other releases in the repository are never touched.
  gh release list --limit 200 --json tagName,createdAt \
    --jq '[.[] | select(.tagName | test("^fwgen-[0-9a-f]{16}$"))] | sort_by(.createdAt) | reverse | .[10:] | .[].tagName' |
    while read -r old; do
      gh release delete "$old" --yes --cleanup-tag || true
    done
}

case ${1:-} in
  prepare | manifest | image | publish) "cmd_$1" ;;
  *) echo "usage: $0 prepare|manifest|image|publish" >&2; exit 2 ;;
esac
