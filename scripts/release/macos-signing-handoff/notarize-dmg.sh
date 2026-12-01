#!/bin/bash
# 输入是已经完成 Developer ID 签名的 App；支持 Electron 或其他框架。
# 用法：bash notarize-dmg.sh /path/MyApp.app /path/MyApp-1.0.0.dmg [/path/安装说明.md]
set -euo pipefail
umask 077
die() { echo "错误：$*" >&2; exit 1; }
[[ $# -eq 2 || $# -eq 3 ]] || die "需要已签名的 .app、输出 .dmg 路径，以及可选的安装说明路径"
INSTALL_GUIDE="${3:-}"
[[ $# -ne 3 || -f "$INSTALL_GUIDE" ]] || die "找不到安装说明文件"
: "${IDENTITY:?请设置完整的 Developer ID Application 签名名称}"
: "${TEAM_ID:?请设置证书所属的 Team ID}"
: "${SIGN_KEYCHAIN:?请设置签名和公证凭据所在的钥匙串路径}"
: "${NOTARY_PROFILE:?请设置公证 profile 名称}"
[[ "$IDENTITY" == 'Developer ID Application: '* ]] || die "IDENTITY 必须是 Developer ID Application"
[[ "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] || die "Team ID 应为 10 位字母数字，不能填 Issuer ID"
[[ -d "$1" && "$1" == *.app ]] || die "输入不是 .app 目录"
[[ -f "$SIGN_KEYCHAIN" ]] || die "找不到 SIGN_KEYCHAIN 指定的钥匙串"
[[ "$2" == *.dmg ]] || die "输出文件名必须以 .dmg 结尾"
[[ ! -e "$2" && ! -e "$2.notary-submit.json" && ! -e "$2.notary-log.json" ]] || die "输出或日志已存在，请换一个输出文件名"
xcrun --find notarytool >/dev/null
xcrun --find stapler >/dev/null

APP="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
APP_NAME="$(basename "$APP" .app)"
mkdir -p "$(dirname "$2")"
OUT="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
SUBMIT_JSON="$OUT.notary-submit.json"
NOTARY_LOG="$OUT.notary-log.json"
WORK="$(mktemp -d "$(dirname "$OUT")/.mac-release.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# 校验签名与嵌套资源；不使用 --deep 执行签名。
codesign --verify --deep --strict --verbose=2 "$APP"
codesign --display --verbose=4 "$APP" 2>"$WORK/signature.txt"
grep -Fqx "Authority=$IDENTITY" "$WORK/signature.txt" || die "App 的签名身份与 IDENTITY 不一致"
grep -Fqx "TeamIdentifier=$TEAM_ID" "$WORK/signature.txt" || die "App 的 Team ID 不一致"
grep -Eq '^CodeDirectory .*flags=.*runtime' "$WORK/signature.txt" || die "App 未开启 Hardened Runtime"
grep -q '^Timestamp=' "$WORK/signature.txt" || die "App 缺少安全时间戳"

mkdir "$WORK/stage"
ditto "$APP" "$WORK/stage/$APP_NAME.app"
ln -s /Applications "$WORK/stage/Applications"
# hi harness 接入：保留面向使用者的安装说明，公证流程不变。
if [[ $# -eq 3 ]]; then ditto "$INSTALL_GUIDE" "$WORK/stage/安装说明.md"; fi
# hi harness 接入：与普通打包共用安装引导和顺序压缩，公证流程不变。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node "$SCRIPT_DIR/../../build/macos-dmg.mjs" "$WORK/stage" "$APP_NAME" "$OUT"
codesign --force --sign "$IDENTITY" --timestamp --keychain "$SIGN_KEYCHAIN" "$OUT"
codesign --verify --verbose=2 "$OUT"

# 不仅检查进程退出码，还检查 Apple 返回的 Accepted 状态；保留响应与诊断日志。
SUBMIT_RC=0
xcrun notarytool submit "$OUT" --keychain-profile "$NOTARY_PROFILE" \
  --keychain "$SIGN_KEYCHAIN" --wait --timeout 30m --output-format json \
  >"$SUBMIT_JSON" || SUBMIT_RC=$?
SUBMISSION_ID="$(plutil -extract id raw -o - "$SUBMIT_JSON" 2>/dev/null || true)"
STATUS="$(plutil -extract status raw -o - "$SUBMIT_JSON" 2>/dev/null || true)"
if [[ -n "$SUBMISSION_ID" && ( "$STATUS" == Accepted || "$STATUS" == Invalid || "$STATUS" == Rejected ) ]]; then
  xcrun notarytool log "$SUBMISSION_ID" "$NOTARY_LOG" \
    --keychain-profile "$NOTARY_PROFILE" --keychain "$SIGN_KEYCHAIN" \
    || die "公证日志下载失败；保留现有 DMG 和提交响应，稍后按 submission id 重取日志"
fi
[[ "$SUBMIT_RC" -eq 0 && "$STATUS" == Accepted ]] \
  || die "公证未确认通过（status=${STATUS}，exit=${SUBMIT_RC}）。查看 ${SUBMIT_JSON}；如有 submission id，请先查询状态，不要重复提交。"
xcrun stapler staple "$OUT"
xcrun stapler validate "$OUT"
codesign --verify --verbose=2 "$OUT"
spctl --assess --type open --context context:primary-signature --verbose=2 "$OUT"
echo "DMG 签名、公证及票据检查通过：$OUT"
echo "下一步：通过实际分发渠道下载，在测试 Mac 上安装、启动并检查核心功能。"
