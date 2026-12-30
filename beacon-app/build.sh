#!/usr/bin/env bash
# Збирає beacon.apk без Android Studio.
# Потрібні пакети Ubuntu: aapt apksigner zipalign dalvik-exchange android-sdk-platform-23 і JDK.
# Ключ підпису (KEYSTORE) у репозиторій не класти. Без старого ключа оновлення ставиться лише після видалення застосунку.
set -euo pipefail
cd "$(dirname "$0")"
OUT="${OUT:-build}"; KEYSTORE="${KEYSTORE:-$OUT/beacon.keystore}"
SDK="${SDK:-/usr/lib/android-sdk/platforms/android-23/android.jar}"
rm -rf "$OUT/gen" "$OUT/classes" "$OUT/test"; mkdir -p "$OUT"/{gen,classes,test}

javac -nowarn -d "$OUT/test" src/ua/dtekmonitor/beacon/{Link,Sender}.java test/LinkTest.java
java -cp "$OUT/test" -Dhttp.proxyHost= ua.dtekmonitor.beacon.LinkTest

aapt package -f -M AndroidManifest.xml -S res -I "$SDK" -J "$OUT/gen" -F "$OUT/raw.apk"
javac -nowarn -Xlint:-options -source 8 -target 8 -bootclasspath "$SDK" -d "$OUT/classes" \
  $(find src "$OUT/gen" -name '*.java')
dalvik-exchange --dex --min-sdk-version=23 --output="$OUT/classes.dex" "$OUT/classes"
(cd "$OUT" && aapt add raw.apk classes.dex > /dev/null)
zipalign -f 4 "$OUT/raw.apk" "$OUT/aligned.apk"
[ -f "$KEYSTORE" ] || keytool -genkeypair -keystore "$KEYSTORE" -storepass beacon-app -alias beacon \
  -dname "CN=beacon" -keyalg RSA -keysize 2048 -validity 20000 2> /dev/null
apksigner sign --ks "$KEYSTORE" --ks-pass pass:beacon-app --out "$OUT/beacon.apk" "$OUT/aligned.apk"
apksigner verify "$OUT/beacon.apk"
echo "Готово: $OUT/beacon.apk"
