/**
 * Save a generated PDF to disk.
 *
 * Inside the Tauri desktop shell this opens the native OS Save As dialog and
 * writes the bytes directly (no browser download bar). In a normal browser it
 * falls back to the existing Blob <a download> flow, so `npm run dev` and the
 * static web build keep working unchanged.
 */

type SaveDialogOptions = Parameters<typeof import('@tauri-apps/plugin-dialog').save>[0];

interface TauriGlobal {
  dialog?: { save(options?: SaveDialogOptions): Promise<string | null> };
  fs?: { writeFile(path: string, data: Uint8Array): Promise<void> };
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * `withGlobalTauri` exposes the plugins without a bundler dependency; the
 * npm imports remain as a fallback for projects that install the packages.
 */
async function resolveTauriApis(): Promise<{
  dialog: { save(options?: SaveDialogOptions): Promise<string | null> };
  fs: { writeFile(path: string, data: Uint8Array): Promise<void> };
}> {
  const global = (window as Window & { __TAURI__?: TauriGlobal }).__TAURI__;
  if (global?.dialog && global.fs) return { dialog: global.dialog, fs: global.fs };
  const dialogId = '@tauri-apps/plugin-dialog';
  const fsId = '@tauri-apps/plugin-fs';
  const [dialog, fs] = await Promise.all([
    import(/* @vite-ignore */ dialogId) as Promise<
      typeof import('@tauri-apps/plugin-dialog')
    >,
    import(/* @vite-ignore */ fsId) as Promise<typeof import('@tauri-apps/plugin-fs')>,
  ]);
  return { dialog, fs };
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Returns false when the user cancels the native Save As dialog. */
export async function savePdf(blob: Blob, filename: string): Promise<boolean> {
  if (!isTauriRuntime()) {
    downloadBlob(blob, filename);
    return true;
  }

  const { dialog, fs } = await resolveTauriApis();
  const path = await dialog.save({
    title: 'Save PDF',
    defaultPath: filename.endsWith('.pdf') ? filename : `${filename}.pdf`,
    filters: [{ name: 'PDF document', extensions: ['pdf'] }],
  });
  if (!path) return false;
  const target = path.toLowerCase().endsWith('.pdf') ? path : `${path}.pdf`;
  await fs.writeFile(target, new Uint8Array(await blob.arrayBuffer()));
  return true;
}
