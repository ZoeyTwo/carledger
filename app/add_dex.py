"""把 classes.dex 以不压缩方式加入 APK (dalvik 要求 dex 必须是 STORED)。"""
import sys
import zipfile

apk, dex = sys.argv[1], sys.argv[2]
with open(dex, "rb") as f:
    data = f.read()
with zipfile.ZipFile(apk, "a") as z:
    zi = zipfile.ZipInfo("classes.dex")
    zi.compress_type = zipfile.ZIP_STORED
    z.writestr(zi, data)
