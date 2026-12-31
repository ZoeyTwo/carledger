#!/usr/bin/env bash
# 车辆账本 APK 构建脚本 (不依赖 gradle, 只需要 Android SDK 的命令行工具和 JDK 17)。
# 用法: bash build.sh    产物: dist/carledger-v<版本>.apk
#
# 需要的环境:
#   ANDROID_HOME        Android SDK 的位置(里面有 build-tools/<版本> 和 platforms/android-33)
#   JAVA_HOME           JDK 17 的位置(或者 PATH 里的 java 就是 17)
#   CARLEDGER_KEYSTORE  签名密钥库(.keystore)的位置, 以及 CARLEDGER_KEY_ALIAS / CARLEDGER_STORE_PASS / CARLEDGER_KEY_PASS
#                       签名密钥不属于源码, 不要放进仓库
set -euo pipefail
cd "$(dirname "$0")"

fail() { echo "BUILD FAILED: $1" >&2; exit 1; }
[ -n "${ANDROID_HOME:-}" ] || fail "请先设置 ANDROID_HOME (Android SDK 的位置)"
[ -n "${CARLEDGER_KEYSTORE:-}" ] || fail "请先设置 CARLEDGER_KEYSTORE (签名密钥库的位置; 密钥不要放进仓库)"
[ -f "$CARLEDGER_KEYSTORE" ] || fail "找不到签名密钥库: $CARLEDGER_KEYSTORE"

# build-tools 用目录里版本最高的那个
BT_DIR=$(ls -d "$ANDROID_HOME"/build-tools/*/ 2>/dev/null | sort -V | tail -1)
[ -n "$BT_DIR" ] || fail "在 $ANDROID_HOME/build-tools 下找不到 build-tools"
BT=${BT_DIR%/}
AJ="$ANDROID_HOME/platforms/android-33/android.jar"
[ -f "$AJ" ] || fail "找不到 $AJ (需要 platforms;android-33)"

# d8 / apksigner 需要 Java 11 以上: 优先用 JAVA_HOME, 否则用 PATH 里的 java
# JAVA_HOME 写成 Windows 路径(C:\\jdk)或 shell 路径(/c/jdk)都可以
if [ -n "${JAVA_HOME:-}" ]; then
  case "$JAVA_HOME" in [A-Za-z]:*) JAVA_HOME=$(cygpath -u "$JAVA_HOME" 2>/dev/null || echo "$JAVA_HOME") ;; esac
  export PATH="$JAVA_HOME/bin:$PATH"
fi
JAVAC_BIN=$(command -v javac || command -v javac.exe || true)
[ -n "$JAVAC_BIN" ] || fail "找不到 javac: 请设置 JAVA_HOME (JDK 17 的位置), 或把 JDK 的 bin 目录加进 PATH"
JAVAC_VERSION=$("$JAVAC_BIN" -version 2>&1 | grep -oE '[0-9]+' | head -1)
[ "$JAVAC_VERSION" -ge 11 ] || fail "需要 JDK 11 以上 (当前: $("$JAVAC_BIN" -version 2>&1))"

# Windows 的 Git Bash 下, SDK 的工具带 .exe 或 .bat 后缀; 按实际存在的文件名调用
tool() { local n; for n in "$1" "$1.exe" "$1.bat"; do [ -e "$BT/$n" ] && { echo "$BT/$n"; return; }; done; fail "找不到 $BT/$1"; }
AAPT2=$(tool aapt2); D8=$(tool d8); ZIPALIGN=$(tool zipalign); APKSIGNER=$(tool apksigner)

KS="$CARLEDGER_KEYSTORE"
KS_ALIAS="${CARLEDGER_KEY_ALIAS:-android}"
STORE_PASS="${CARLEDGER_STORE_PASS:?请设置 CARLEDGER_STORE_PASS}"
KEY_PASS="${CARLEDGER_KEY_PASS:?请设置 CARLEDGER_KEY_PASS}"
VER=$(grep -o 'android:versionName="[^"]*"' AndroidManifest.xml | cut -d'"' -f2)

# 页面文件在 app/web/, 打包时复制到 assets/(APK 里的页面通过 assets 加载)
rm -rf assets && mkdir -p assets
cp web/index.html web/app.js web/deepal.js web/store.js web/ledger.js assets/# 收款码(关于页面里显示)
cp web/donate_alipay.jpg web/donate_wechat.jpg assets/

rm -rf build && mkdir -p build/gen build/classes build/dex dist

"$AAPT2" compile --dir res -o build/compiled.flata
"$AAPT2" link -o build/base.apk -I "$AJ" --manifest AndroidManifest.xml -A assets build/compiled.flata --java build/gen
javac -encoding UTF-8 -source 17 -target 17 -classpath "$AJ" -d build/classes build/gen/com/hepburn/carledger/R.java src/com/hepburn/carledger/MainActivity.java
"$D8" --release --lib "$AJ" --min-api 26 --output build/dex build/classes/com/hepburn/carledger/*.class
python -I add_dex.py build/base.apk build/dex/classes.dex
"$ZIPALIGN" -f -p 4 build/base.apk build/aligned.apk
"$APKSIGNER" sign --ks "$KS" --ks-key-alias "$KS_ALIAS" --ks-pass "pass:$STORE_PASS" --key-pass "pass:$KEY_PASS" --out "dist/carledger-v$VER.apk" build/aligned.apk
"$APKSIGNER" verify --print-certs "dist/carledger-v$VER.apk" | head -3
ls -la "dist/carledger-v$VER.apk"
echo "BUILD OK: dist/carledger-v$VER.apk"
