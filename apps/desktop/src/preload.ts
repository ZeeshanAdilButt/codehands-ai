import { contextBridge, ipcRenderer } from 'electron'

/** What the page can ask of the desktop shell. Each call is checked by the shell against the page that sent it. */
contextBridge.exposeInMainWorld('jiffyDesktop', {
  pickFolder: (o: { title?: string; defaultPath?: string }) => ipcRenderer.invoke('jiffy:pick-folder', o) as Promise<string | null>,
  voiceTyping: () => ipcRenderer.invoke('jiffy:voice-typing') as Promise<boolean>,
  signIn: () => ipcRenderer.invoke('jiffy:sign-in') as Promise<boolean>,
  start: () => ipcRenderer.invoke('jiffy:start') as Promise<boolean>,
  useBuiltInDatabase: () => ipcRenderer.invoke('jiffy:use-built-in') as Promise<boolean>,
})
