const fs = require('node:fs');
const path = require('node:path');
const { createSettings, normalizeSettings, assertLaunchSettingsMutable } = require('../core/settings');
const { Events } = require('../core/events');
const { Session } = require('../core/session');
const { writeJson } = require('../core/storage');
const { loadDictionary } = require('../features/i18n');
const { Updater } = require('../features/updater');
const { CdpHub } = require('../adapters/desktop/cdp');
const { rendererSource } = require('../adapters/desktop/renderer');
const { createDesktopAdapter } = require('../adapters/desktop');
const { createHost } = require('./host');
const { createAutoStart } = require('./autostart');
const { createApi } = require('./api');
const { LanguageService } = require('../adapters/desktop/language-service');
const { ContextMonitor } = require('../features/context-monitor');
const { ConversationDbContext } = require('../features/conversation-db-context');
const { TranscriptContext } = require('../features/transcript-context');

function createApplication({
  rootDir,
  dataDir,
  native = false,
  testMode = false,
  execPath = process.env.EASYAG_EXEC_PATH || '',
  autostartLaunch = process.env.EASYAG_AUTOSTART === '1',
  autoStart: injectedAutoStart,
  fetchBytes,
  onClose = () => {}
}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const events = new Events(dataDir);
  const settings = createSettings(path.join(dataDir, 'settings.json'));
  const desktop = createDesktopAdapter(testMode);
  let dictionary = loadDictionary(rootDir, dataDir);
  const host = createHost({ native, testMode, events });
  const autoStart = injectedAutoStart || createAutoStart({ native, execPath, testMode });
  const contextMonitor = new ContextMonitor(
    new LanguageService({ profile: desktop.profile }),
    { transcriptFallback: new ConversationDbContext({ fallback: new TranscriptContext() }) }
  );
  let session;
  let lastStatus = '';
  let lastCdpError = '';
  const cdp = new CdpHub({
    profile: desktop.profile,
    source: (binding, target) => rendererSource(dictionary, settings.get(), binding, target),
    onMetrics: id => settings.get().enableContextMonitor && session?.phase === 'running' && !testMode
      ? contextMonitor.sample(id) : Promise.resolve({ conversationId: id, state: 'unavailable', context: null, speed: null }),
    onStop: () => contextMonitor.reset(),
    onStatus: status => {
      const key = JSON.stringify([status.cdpSockets, status.cdpTargets, status.cdpError]);
      if (key === lastStatus) return;
      lastStatus = key;
      if (status.cdpError && status.cdpError !== '等待 AG 页面' && status.cdpError !== lastCdpError) {
        lastCdpError = status.cdpError;
        events.log('SYSTEM', status.cdpError, 'tag-alert');
      } else if (!status.cdpError || status.cdpSockets > 0) {
        lastCdpError = '';
      }
      events.publish({ status: status.cdpSockets ? '增强功能已连接' : '等待连接', ...session.snapshot(), ...status });
    }
  });
  session = new Session({ settings, desktop, cdp, events, host, testMode, onStart: ({ target, pid }) => {
    contextMonitor.client.profile = target.profile;
    contextMonitor.client.target = target.id;
    contextMonitor.client.parentPid = pid;
    cdp.pinnedPort = Boolean(pid);
    contextMonitor.reset();
  } });
  const updater = new Updater({
    rootDir, dataDir, settings, events,
    ...(fetchBytes ? { fetchBytes } : {}),
    onDictionaryUpdated: async () => {
      dictionary = loadDictionary(app.rootDir, dataDir);
      await cdp.refresh();
      const count = Object.keys(dictionary).length;
      events.publish({ dictEntries: count, ...updater.currentState() });
      return count;
    },
    onRuntimeUpdated: async nextRoot => {
      app.rootDir = nextRoot;
    }
  });
  let closing;
  const app = {
    rootDir, dataDir, events, settings, desktop, host, autoStart, cdp, session, contextMonitor, updater,
    status() {
      const currentSettings = settings.get();
      const allTargets = desktop.discoverAllTargets ? desktop.discoverAllTargets(currentSettings) : {};
      const active = session.activeTarget || (desktop.resolveTarget ? desktop.resolveTarget(currentSettings.targetApp, currentSettings) : { id: 'hub', name: 'Antigravity' });
      const bothInstalled = Boolean(allTargets.hub?.exists && allTargets.ide?.exists);
      return {
        ...currentSettings,
        proxyHost: currentSettings.host,
        autoStartSupported: Boolean(autoStart.supported),
        ...session.snapshot(),
        ...cdp.status,
        ...updater.currentState(),
        dictEntries: Object.keys(dictionary).length,
        capabilities: active.capabilities || desktop.capabilities,
        targets: allTargets,
        activeTarget: active.id,
        targetName: active.name,
        bothInstalled
      };
    },
    async reloadDictionary() {
      dictionary = loadDictionary(rootDir, dataDir);
      await cdp.refresh();
      const count = Object.keys(dictionary).length;
      events.publish({ dictEntries: count });
      return { ok: true, dictEntries: count };
    },
    async configure(input) {
      const previous = settings.get();
      assertLaunchSettingsMutable(input, previous, session.phase);
      const validated = normalizeSettings(input, previous);
      if (validated.autoStart !== previous.autoStart) {
        await autoStart.setEnabled(validated.autoStart);
      }
      const next = settings.update(input);
      if (next.enableContextMonitor !== previous.enableContextMonitor) contextMonitor.reset();
      await cdp.refresh();
      if (next.autoStart !== previous.autoStart) {
        events.log('SYSTEM', next.autoStart ? '已开启开机自动启动（静默启动至托盘）' : '已关闭开机自动启动', 'tag-proxy');
        events.publish(app.status());
      }
      if (next.enableI18n !== previous.enableI18n) events.log('I18N', next.enableI18n ? '汉化已开启' : '汉化已关闭，原文已恢复', 'tag-i18n');
      if (next.enableContextMonitor !== previous.enableContextMonitor) events.log('SYSTEM', next.enableContextMonitor ? '上下文监控已开启（只读）' : '上下文监控已关闭，上下文圆环已移除', 'tag-proxy');
      if (input.enableProxy !== undefined && input.enableProxy !== previous.enableProxy) {
        const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(next.host || '127.0.0.1');
        const proxyLabel = isLoopback ? '免 TUN 本地代理' : '免 TUN 代理';
        events.log('SYSTEM', next.enableProxy ? `${proxyLabel}已开启（${next.host || '127.0.0.1'}:${next.port}）` : '免 TUN 代理已关闭（直连模式）', 'tag-proxy');
      }
      const hostChanged = (input.host !== undefined || input.proxyHost !== undefined) && next.host !== previous.host;
      const portChanged = input.port !== undefined && Number(input.port) !== previous.port;
      if (hostChanged || portChanged) {
        events.log('SYSTEM', `已更新代理目标: ${next.host}:${next.port}`, 'tag-proxy');
      }
      if (input.targetApp !== undefined && input.targetApp !== previous.targetApp) {
        const target = desktop.resolveTarget ? desktop.resolveTarget(next.targetApp, next) : { name: next.targetApp };
        events.log('SYSTEM', `已切换启动目标为: ${target.fullName || target.name}`, 'tag-proxy');
        events.publish(app.status());
      }
      if (input.customHubPath !== undefined && input.customHubPath !== previous.customHubPath) {
        events.log('SYSTEM', next.customHubPath ? `已更新桌面版路径: ${next.customHubPath}` : '已恢复桌面版默认检测路径', 'tag-proxy');
        events.publish(app.status());
      }
      if (input.customIdePath !== undefined && input.customIdePath !== previous.customIdePath) {
        events.log('SYSTEM', next.customIdePath ? `已更新 IDE 路径: ${next.customIdePath}` : '已恢复 IDE 默认检测路径', 'tag-proxy');
        events.publish(app.status());
      }
      return next;
    },
    async start() {
      const port = await api.listen(native ? 0 : 19823);
      events.log('SYSTEM', `EasyAG 桌面内核就绪，已载入 ${Object.keys(dictionary).length} 条汉化词条`, 'tag-proxy');
      if (autostartLaunch) {
        events.log('SYSTEM', '已随系统开机启动，当前在托盘静默运行', 'tag-proxy');
      }
      if (autoStart.supported && !testMode && settings.get().autoStart) {
        try {
          const synced = await autoStart.sync(true);
          if (synced?.synced) {
            events.log('SYSTEM', '已同步更新开机启动路径', 'tag-proxy');
          }
        } catch (error) {
          events.log('SYSTEM', `同步开机启动失败: ${error.message}`, 'tag-warn');
        }
      }
      if (process.env.EASYAG_READY_FILE) writeJson(process.env.EASYAG_READY_FILE, { port, pid: process.pid });
      if (!native && !testMode) host.open(`http://127.0.0.1:${port}`);
      void session.attachExisting().catch(error => events.log('SYSTEM', error.message, 'tag-warn'));
      return port;
    },
    close(reason) {
      if (closing) return closing;
      closing = (async () => {
        events.log('SYSTEM', '正在退出: ' + reason, 'tag-warn');
        const result = await session.close(reason);
        host.dispose();
        api.close();
        onClose(result);
        return result;
      })();
      return closing;
    }
  };
  const api = createApi(app);
  app.api = api;
  return app;
}

module.exports = { createApplication };
