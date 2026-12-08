const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('streamShelfBridge', {
  isDesktop: true,
  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximize: () => ipcRenderer.invoke('window:maximize'),
  close: () => ipcRenderer.invoke('window:close'),
  setAlwaysOnTop: (flag) => ipcRenderer.invoke('window:set-top', flag),
  toggleFullscreen: () => ipcRenderer.invoke('window:toggle-fullscreen'),
  onMaximized: (cb) => ipcRenderer.on('window:maximized', (_e, val) => cb(val)),

  getAuthStatus: () => ipcRenderer.invoke('auth:status'),
  login: (platform) => ipcRenderer.invoke('auth:login', platform),
  importYouTubeCookies: (raw) => ipcRenderer.invoke('auth:import-yt-cookies', raw),
  logout: (platform) => ipcRenderer.invoke('auth:logout', platform),
  onAuthUpdated: (cb) => ipcRenderer.on('auth:updated', (_e, status) => cb(status)),

  setNetConfig: (cfg) => ipcRenderer.invoke('net:set-config', cfg),
  getNetStats: () => ipcRenderer.invoke('net:stats'),
  testAdblock: () => ipcRenderer.invoke('net:test-adblock'),
  onAdShieldEvent: (cb) => ipcRenderer.on('adshield:event', (_e, ev) => cb(ev)),

  getTwitchDirectory: (opts) => ipcRenderer.invoke('twitch:directory', opts),
  searchTwitch: (q) => ipcRenderer.invoke('twitch:search', q),
  getChannelExtras: (login) => ipcRenderer.invoke('twitch:channel-extras', login),
  checkFavorites: (logins) => ipcRenderer.invoke('twitch:check-favorites', logins),
  tryAutoClaim: (login) => ipcRenderer.invoke('twitch:auto-claim', login),
  modAction: (payload) => ipcRenderer.invoke('twitch:mod-action', payload),

  sendNotification: (payload) => ipcRenderer.invoke('notify:send', payload),
  onNotificationClicked: (cb) => ipcRenderer.on('notify:clicked', (_e, data) => cb(data)),
  openExternal: (url) => ipcRenderer.invoke('external:open', url),
  launchStreamlink: (url, quality) => ipcRenderer.invoke('streamlink:launch', { url, quality }),

  getAppVersion: () => ipcRenderer.invoke('updater:get-version'),
  checkForUpdates: (repo) => ipcRenderer.invoke('updater:check', repo),
  downloadAndInstallUpdate: (payload) => ipcRenderer.invoke('updater:download-install', payload),
  onUpdateProgress: (cb) => ipcRenderer.on('updater:progress', (_e, p) => cb(p)),

  getPollsAndPredictions: (login) => ipcRenderer.invoke('twitch:polls-predictions', login),
  setDiscordRpcEnabled: (flag) => ipcRenderer.invoke('discord:set-enabled', flag),
  updateDiscordActivity: (payload) => ipcRenderer.invoke('discord:set-activity', payload),
  setGlobalHotkeys: (flag) => ipcRenderer.invoke('hotkeys:set-enabled', flag),
  onHotkeyAction: (cb) => ipcRenderer.on('hotkey:action', (_e, action) => cb(action))
});
