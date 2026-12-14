import { useMemo, useState, useSyncExternalStore, type Ref } from "react";
import { Star } from "lucide-react";
import type { ModelInfo } from "@contract/types";
import { useI18n } from "@/i18n";
import { scaledChatFont } from "@/lib/chat-appearance";
import { favoriteId, sortedModelGroups, type ModelOrder } from "@/lib/model-ranking";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";

const key = "pi-desktop:model-favorites";
const listeners = new Set<() => void>();
let memory: string | undefined;
function read() {
  try {
    return memory ?? window.localStorage.getItem(key) ?? "[]";
  } catch {
    return memory ?? "[]";
  }
}
function parse(raw: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(raw);
    if (Array.isArray(ids)) return new Set(ids.filter((id) => typeof id === "string"));
  } catch {
    /* Ignore damaged local display preferences. */
  }
  return new Set();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  const storage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) {
      memory = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") window.addEventListener?.("storage", storage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener?.("storage", storage);
  };
}
function toggle(model: ModelInfo) {
  const id = favoriteId(model),
    ids = parse(read());
  if (ids.has(id)) ids.delete(id);
  else ids.add(id);
  const value = JSON.stringify([...ids]);
  try {
    window.localStorage.setItem(key, value);
    memory = undefined;
  } catch {
    memory = value;
  }
  for (const listener of listeners) listener();
}

export function useModelPicker(models: readonly ModelInfo[], query: string) {
  const [order, setOrder] = useState<ModelOrder>("recommended");
  const raw = useSyncExternalStore(subscribe, read, () => "[]");
  const favorites = useMemo(() => parse(raw), [raw]);
  const groups = useMemo(() => sortedModelGroups(models, query, favorites, order), [models, query, favorites, order]);
  return { groups, order, setOrder, favorites };
}

export function ModelPickerControls({
  query,
  onQuery,
  picker,
  chat = false,
  searchRef,
  actions,
  onClose,
}: {
  query: string;
  onQuery: (value: string) => void;
  picker: ReturnType<typeof useModelPicker>;
  chat?: boolean;
  searchRef?: Ref<HTMLInputElement>;
  actions?: React.ReactNode;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const search = t("searchModels", "Search models…");
  const fontSize = chat ? scaledChatFont(12) : 12;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        background: "var(--bg)",
        ...(chat ? { position: "sticky", top: 0, zIndex: 1, padding: 8 } : {}),
      }}
    >
      <Input
        ref={searchRef}
        type="search"
        size="sm"
        value={query}
        autoFocus={chat}
        placeholder={search}
        aria-label={search}
        style={{ flex: 1, minWidth: 0, fontSize }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            if (query) onQuery("");
            else onClose?.();
          }
        }}
        onChange={(event) => onQuery(event.target.value)}
      />
      <Select
        size="sm"
        aria-label={t("modelOrder", "Sort models")}
        style={{ maxWidth: "44%", fontSize }}
        value={picker.order}
        onChange={(value) => picker.setOrder(value === "name" ? "name" : "recommended")}
        options={[
          { value: "recommended", label: t("modelRecommendedOrder", "Recommended") },
          { value: "name", label: t("modelNameOrder", "By name") },
        ]}
      />
      {actions}
    </div>
  );
}

export function FavoriteModelButton({ model, favorites }: { model: ModelInfo; favorites: ReadonlySet<string> }) {
  const { t } = useI18n();
  const selected = favorites.has(favoriteId(model));
  const title = (
    selected ? t("modelUnfavorite", "Remove {model} from favorites") : t("modelFavorite", "Add {model} to favorites")
  ).replace("{model}", model.provider + "/" + model.id);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      pressed={selected}
      title={title}
      aria-label={title}
      onClick={() => toggle(model)}
      style={{
        alignSelf: "center",
        flexShrink: 0,
        width: 30,
        height: 30,
        color: selected ? "var(--accent)" : "var(--text-dim)",
      }}
    >
      <Star size={14} strokeWidth={1.7} fill={selected ? "currentColor" : "none"} aria-hidden="true" />
    </Button>
  );
}

export function ModelLabel({ label }: { label?: string }) {
  return label ? (
    <small
      style={{
        display: "inline-block",
        maxWidth: "100%",
        overflowWrap: "anywhere",
        whiteSpace: "normal",
        fontSize: "0.85em",
        lineHeight: 1.45,
        marginLeft: 5,
        padding: "1px 5px",
        borderRadius: 4,
        color: "var(--text-muted)",
        background: "var(--bg-hover)",
      }}
    >
      {label}
    </small>
  ) : null;
}
