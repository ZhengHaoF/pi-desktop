/**
 * Floating plan card, top-right of the conversation. Mirrors the plan the agent
 * wrote with `todo_write`: the model owns the list, the user only reads it, so
 * rows are deliberately not interactive.
 */

import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "@/i18n";
import type { TodoPlanState } from "@/lib/types";
import { Button } from "./ui/Button";
import { Check, ChevronDown, ChevronUp, ListTodo, Trash2, X } from "lucide-react";
import "./todo-panel.css";

export interface TodoPanelProps {
  plan: TodoPlanState;
  /** Dock below the notice shelf instead of at the very top. */
  onDismiss?: () => void;
  /** Persistently clears the active plan on the session branch. */
  onClear?: () => void;
}

function statusLabel(status: TodoPlanState["items"][number]["status"], t: (key: string, fallback: string) => string) {
  if (status === "completed") return t("todoStatusCompleted", "Completed");
  if (status === "in_progress") return t("todoStatusInProgress", "In progress");
  return t("todoStatusPending", "Not started");
}

export function TodoPanel({ plan, onDismiss, onClear }: TodoPanelProps) {
  const { t } = useI18n();
  const contentId = useId();
  const done = plan.completed >= plan.items.length && plan.items.length > 0;
  // A finished plan collapses on its own: the user no longer needs the detail.
  const [collapsed, setCollapsed] = useState(done);
  const collapsedByUser = useRef(false);

  useEffect(() => {
    if (done) setCollapsed(true);
    else if (!collapsedByUser.current) setCollapsed(false);
  }, [done]);

  const active = plan.items.find((item) => item.status === "in_progress");
  const summary = active?.content ?? plan.items[plan.items.length - 1]?.content ?? "";
  const inProgress = plan.items.filter((item) => item.status === "in_progress").length;
  const pending = plan.items.filter((item) => item.status === "pending").length;
  const percent = plan.items.length > 0 ? Math.min(100, Math.round((plan.completed / plan.items.length) * 100)) : 0;

  return (
    <div className="todo-panel" role="region" aria-label={t("todoPlanTitle", "Plan")} data-complete={done}>
      <div className="todo-panel-header">
        <Button
          variant="ghost"
          className="todo-panel-toggle"
          onClick={() => {
            collapsedByUser.current = !collapsed;
            setCollapsed(!collapsed);
          }}
          aria-expanded={!collapsed}
          aria-controls={contentId}
          title={collapsed ? t("todoPlanExpand", "Show plan") : t("todoPlanCollapse", "Hide plan")}
        >
          <span className="todo-panel-icon" aria-hidden="true">
            <ListTodo size={15} />
          </span>
          <span className="todo-panel-title">{t("todoPlanTitle", "Plan")} </span>
          <span className="todo-panel-count">
            {plan.completed}/{plan.items.length}
          </span>
          {plan.items.length > 0 ? <span className="todo-panel-percent">{percent}%</span> : null}
          {collapsed ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
        </Button>
        {onClear ? (
          <Button
            variant="ghost"
            size="icon"
            className="todo-panel-dismiss"
            onClick={onClear}
            title={t("todoPlanClear", "Clear plan")}
            aria-label={t("todoPlanClear", "Clear plan")}
          >
            <Trash2 size={13} aria-hidden="true" />
          </Button>
        ) : null}
        {onDismiss ? (
          <Button
            variant="ghost"
            size="icon"
            className="todo-panel-dismiss"
            onClick={onDismiss}
            title={t("todoPlanDismiss", "Hide until the plan changes")}
            aria-label={t("todoPlanDismiss", "Hide until the plan changes")}
          >
            <X size={13} aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      <div className="todo-panel-progress" aria-hidden="true">
        <div className="todo-panel-progress-fill" style={{ width: `${percent}%` }} />
      </div>
      <div id={contentId} className="todo-panel-content">
        {collapsed ? (
          summary ? (
            <div className="todo-panel-summary" title={summary}>
              {summary}
            </div>
          ) : null
        ) : (
          <>
            <ol className="todo-panel-list">
              {plan.items.map((item, index) => (
                <li
                  key={index}
                  className="todo-panel-row"
                  data-status={item.status}
                  aria-label={`${statusLabel(item.status, t)}: ${item.content}`}
                >
                  <span className="todo-panel-node" aria-hidden="true">
                    {item.status === "completed" ? <Check size={11} strokeWidth={2} /> : null}
                  </span>
                  <div className="todo-panel-task">
                    {item.status === "in_progress" ? (
                      <span className="todo-panel-caption">{statusLabel(item.status, t)}</span>
                    ) : null}
                    {item.content}
                  </div>
                </li>
              ))}
            </ol>
            <div className="todo-panel-footer">
              <span>
                {plan.completed} {statusLabel("completed", t)}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {inProgress} {statusLabel("in_progress", t)}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {pending} {statusLabel("pending", t)}
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
