"""Replace one entry inside the official DSHgo APK and drop the v1 signature.

The release APK ships only res/raw/mobile_ui.js, res/, resources.arsc,
classes.dex and two libgojni.so files, so a single-file swap is enough to test
the phone-side fix without a full Android toolchain (which would need
libtailscale.aar from gomobile). The result is re-aligned and re-signed with a
local key afterwards, so it cannot be installed over the official app.

usage: repack.py <src.apk> <dst.apk> <mobile_ui.js>
"""
import sys
import zipfile

TARGET = "res/raw/mobile_ui.js"
SIGNATURE_PREFIX = "META-INF/"


def main(src, dst, replacement):
    payload = open(replacement, "rb").read()
    with zipfile.ZipFile(src) as zin:
        entries = zin.infolist()
        if not any(i.filename == TARGET for i in entries):
            raise SystemExit(f"{TARGET} not found in {src}")
        with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
            copied = replaced = skipped = 0
            for info in entries:
                # The old v1 signature cannot survive an edit; apksigner
                # writes a fresh one (v1+v2+v3) over the aligned APK.
                if info.filename.upper().startswith(SIGNATURE_PREFIX):
                    skipped += 1
                    continue
                data = payload if info.filename == TARGET else zin.read(info)
                if info.filename == TARGET:
                    replaced += 1
                out = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                out.compress_type = info.compress_type  # keep resources.arsc and images STORED
                out.external_attr = info.external_attr
                out.create_system = info.create_system
                zout.writestr(out, data)
                copied += 1
            if replaced != 1:
                raise SystemExit(f"expected exactly one replacement, got {replaced}")
    print(f"copied={copied} replaced={replaced} dropped_signature_entries={skipped}")


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    main(sys.argv[1], sys.argv[2], sys.argv[3])
