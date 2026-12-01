import { contextBridge, ipcRenderer } from 'electron';

export interface DuplicateCleanerApi {
  ping: () => Promise<string>;
}

const api: DuplicateCleanerApi = {
  ping: () => ipcRenderer.invoke('app:ping') as Promise<string>,
};

contextBridge.exposeInMainWorld('api', api);
