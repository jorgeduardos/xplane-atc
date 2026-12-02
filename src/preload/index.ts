import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type RendererApi } from '../shared/ipc-contract';

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, v: T): void => cb(v);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Narrow, typed surface. No generic invoke/send is exposed to the renderer.
const api: RendererApi = {
  getSettings: () => ipcRenderer.invoke(IPC.getSettings),
  updateSettings: (patch) => ipcRenderer.invoke(IPC.updateSettings, patch),
  chooseReplayFile: () => ipcRenderer.invoke(IPC.chooseReplayFile),
  startRecording: () => ipcRenderer.invoke(IPC.startRecording),
  stopRecording: () => ipcRenderer.invoke(IPC.stopRecording),
  openRecordingsFolder: () => ipcRenderer.invoke(IPC.openRecordingsFolder),
  onTelemetry: (cb) => subscribe(IPC.telemetry, cb),
  onStatus: (cb) => subscribe(IPC.status, cb),
  onRawFrame: (cb) => subscribe(IPC.rawFrame, cb),
};

contextBridge.exposeInMainWorld('atc', api);
