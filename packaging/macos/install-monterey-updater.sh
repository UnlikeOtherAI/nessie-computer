#!/bin/sh
# Installs the root-owned LaunchDaemon for Nessie Computer on macOS 12 Monterey,
# where SMAppService (macOS 13+) is unavailable. The daemon runs the exact same
# Developer ID-signed helper inside /Applications/Nessie Executor.app, which
# verifies the app seal, installs /Library/Application Support/Nessie Executor,
# and installs /usr/local/bin/nessie-computer.
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this script with sudo." >&2
  exit 1
fi

app="/Applications/Nessie Executor.app"
helper="${app}/Contents/Resources/executor-runtime/nessie-executor-native"
plist="/Library/LaunchDaemons/com.unlikeotherai.nessie.executor.updater.plist"
label="com.unlikeotherai.nessie.executor.updater"

if [ ! -x "$helper" ]; then
  echo "Install Nessie Executor.app into /Applications before running this script." >&2
  exit 1
fi

/usr/bin/codesign --verify --deep --strict "$app"

cat > "$plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.unlikeotherai.nessie.executor.updater</string>
  <key>ProgramArguments</key><array>
    <string>/Applications/Nessie Executor.app/Contents/Resources/executor-runtime/nessie-executor-native</string>
    <string>update-registered-service</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
EOF

chown root:wheel "$plist"
chmod 644 "$plist"
/bin/launchctl bootout "system/${label}" 2>/dev/null || true
/bin/launchctl bootstrap system "$plist"
echo "Installed and started ${label}."
