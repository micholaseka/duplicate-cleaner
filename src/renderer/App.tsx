import { useEffect, useState } from 'react';
import idMessages from './i18n/id.json';

export function App() {
  const [ipcStatus, setIpcStatus] = useState<string>('...');

  useEffect(() => {
    if (window.api?.ping) {
      void window.api.ping().then((res) => setIpcStatus(res));
    }
  }, []);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center p-8 text-center">
      <h1 className="text-3xl font-bold tracking-tight text-slate-900">{idMessages.app.title}</h1>
      <p className="mt-3 max-w-md text-base text-slate-600">{idMessages.app.tagline}</p>
      <span className="mt-6 rounded-full bg-emerald-100 px-4 py-1.5 text-sm font-medium text-emerald-800">
        IPC: {ipcStatus}
      </span>
    </main>
  );
}

export default App;
