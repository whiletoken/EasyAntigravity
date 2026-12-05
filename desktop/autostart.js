const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { normalizePath } = require('../adapters/desktop/discovery');

const WIN_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const WIN_VALUE_NAME = 'EasyAntigravity';
const MAC_LABEL = 'com.easyag.launcher.tauri';
const LINUX_DESKTOP_NAME = 'easyantigravity.desktop';

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeDesktopExec(value) {
  return String(value).replace(/(["$`\\])/g, '\\$1');
}

function buildLaunchCommand(execPath) {
  return `"${execPath}" --autostart`;
}

function buildMacPlist(execPath, label = MAC_LABEL) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(execPath)}</string>`,
    '    <string>--autostart</string>',
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <false/>',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '</dict>',
    '</plist>',
    ''
  ].join('\n');
}

function buildLinuxDesktopEntry(execPath) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=EasyAntigravity',
    'Comment=EasyAntigravity Lite Launcher',
    `Exec="${escapeDesktopExec(execPath)}" --autostart`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    ''
  ].join('\n');
}

function writeTextAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, content, 'utf8');
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

function runExecFile(execFileImpl, file, args) {
  return new Promise((resolve, reject) => {
    execFileImpl(file, args, { windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function isWindowsMissingEntryError(error) {
  const detail = `${error?.stderr || ''}\n${error?.stdout || ''}\n${error?.message || ''}`;
  return /unable to find|cannot find|找不到|不存在|not found/i.test(detail) || error?.code === 1;
}

function createAutoStart({
  native = false,
  execPath = '',
  testMode = false,
  platform = process.platform,
  homeDir = os.homedir(),
  configHome = process.env.XDG_CONFIG_HOME || '',
  execFileImpl = execFile
} = {}) {
  const normalizedExecPath = normalizePath(String(execPath || '').trim());
  const supported = Boolean(native && normalizedExecPath && ['win32', 'darwin', 'linux'].includes(platform));
  const macPlistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`);
  const linuxDesktopPath = path.join(configHome || path.join(homeDir, '.config'), 'autostart', LINUX_DESKTOP_NAME);

  async function inspect() {
    if (!supported) return { supported: false, enabled: false, command: '' };
    if (testMode) return { supported: true, enabled: false, command: '' };
    if (platform === 'win32') {
      try {
        const { stdout } = await runExecFile(execFileImpl, 'reg.exe', ['query', WIN_RUN_KEY, '/v', WIN_VALUE_NAME]);
        const match = stdout.match(/\bREG_(?:SZ|EXPAND_SZ)\s+(.+)$/im);
        const command = match ? match[1].trim() : '';
        return { supported: true, enabled: Boolean(command), command };
      } catch (error) {
        if (isWindowsMissingEntryError(error)) return { supported: true, enabled: false, command: '' };
        throw error;
      }
    }
    if (platform === 'darwin') {
      if (!fs.existsSync(macPlistPath)) return { supported: true, enabled: false, command: '' };
      const content = fs.readFileSync(macPlistPath, 'utf8');
      return { supported: true, enabled: true, command: content };
    }
    if (platform === 'linux') {
      if (!fs.existsSync(linuxDesktopPath)) return { supported: true, enabled: false, command: '' };
      const content = fs.readFileSync(linuxDesktopPath, 'utf8');
      return { supported: true, enabled: true, command: content };
    }
    return { supported: false, enabled: false, command: '' };
  }

  async function setEnabled(enabled) {
    if (testMode) return { ok: true, enabled: Boolean(enabled), skipped: true };
    if (!supported) {
      if (enabled) throw new Error('仅桌面客户端支持开机启动');
      return { ok: true, enabled: false, skipped: true };
    }
    const wantEnabled = Boolean(enabled);
    if (platform === 'win32') {
      if (wantEnabled) {
        await runExecFile(execFileImpl, 'reg.exe', [
          'add', WIN_RUN_KEY, '/v', WIN_VALUE_NAME, '/t', 'REG_SZ', '/d', buildLaunchCommand(normalizedExecPath), '/f'
        ]);
      } else {
        try {
          await runExecFile(execFileImpl, 'reg.exe', ['delete', WIN_RUN_KEY, '/v', WIN_VALUE_NAME, '/f']);
        } catch (error) {
          if (!isWindowsMissingEntryError(error)) throw error;
        }
      }
      return { ok: true, enabled: wantEnabled };
    }
    if (platform === 'darwin') {
      if (wantEnabled) writeTextAtomic(macPlistPath, buildMacPlist(normalizedExecPath));
      else fs.rmSync(macPlistPath, { force: true });
      return { ok: true, enabled: wantEnabled };
    }
    if (platform === 'linux') {
      if (wantEnabled) writeTextAtomic(linuxDesktopPath, buildLinuxDesktopEntry(normalizedExecPath));
      else fs.rmSync(linuxDesktopPath, { force: true });
      return { ok: true, enabled: wantEnabled };
    }
    throw new Error('当前系统暂不支持开机启动');
  }

  async function sync(enabled) {
    if (!supported || testMode || !enabled) return { ok: true, synced: false };
    const state = await inspect();
    if (platform === 'win32') {
      const expected = buildLaunchCommand(normalizedExecPath);
      if (state.enabled && state.command === expected) return { ok: true, synced: false };
    } else if (platform === 'darwin') {
      const expected = buildMacPlist(normalizedExecPath);
      if (state.enabled && state.command === expected) return { ok: true, synced: false };
    } else if (platform === 'linux') {
      const expected = buildLinuxDesktopEntry(normalizedExecPath);
      if (state.enabled && state.command === expected) return { ok: true, synced: false };
    }
    await setEnabled(true);
    return { ok: true, synced: true };
  }

  return {
    supported,
    execPath: normalizedExecPath,
    inspect,
    setEnabled,
    sync
  };
}

module.exports = {
  WIN_RUN_KEY,
  WIN_VALUE_NAME,
  MAC_LABEL,
  LINUX_DESKTOP_NAME,
  buildLaunchCommand,
  buildMacPlist,
  buildLinuxDesktopEntry,
  createAutoStart
};
