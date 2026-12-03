import path from "node:path";
import { desktopDataRoot } from "../desktop-data-root.ts";
import { AiFeedbackStore } from "./store.ts";
import { createAiFeedbackTool } from "./tool.ts";

export const aiFeedbackStore = new AiFeedbackStore(
  path.join(desktopDataRoot(), "ai-feedback-settings.json"),
  path.join(desktopDataRoot(), "ai-feedback-records.json"),
);

export const aiFeedbackTool = createAiFeedbackTool({
  isEnabled: () => aiFeedbackStore.getSettings().enabled,
  submit: (input, metadata) => aiFeedbackStore.add(input, metadata),
});
