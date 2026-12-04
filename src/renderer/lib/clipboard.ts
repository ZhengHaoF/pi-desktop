import { copyText as copyBrowserText } from "../../shared/clipboard.ts";

export async function copyText(text: string): Promise<void> {
  if (typeof window !== "undefined" && window.piBridge?.writeClipboardText) {
    await window.piBridge.writeClipboardText(text);
    return;
  }
  await copyBrowserText(text);
}
