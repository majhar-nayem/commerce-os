import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Problem } from "./api.js";
import { say } from "./announce.js";
import { formatMinor } from "./money.js";

export function Button({ primary, danger, busy, className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean; danger?: boolean; busy?: boolean }) {
  const cls = ["button", primary === true ? "primary" : "", danger === true ? "danger" : "", className ?? ""].filter(Boolean).join(" ");
  // aria-disabled rather than disabled while busy: disabling would drop the keyboard focus.
  return (
    <button
      type="button"
      {...rest}
      className={cls}
      aria-disabled={busy === true || undefined}
      onClick={busy === true ? (e) => e.preventDefault() : rest.onClick}
    >
      {children}
    </button>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <p className="loading" role="status">
      Loading {what}…
    </p>
  );
}

export function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const gone = error instanceof Problem && error.status === 404;
  const text = gone ? "This does not exist, or you have no access to it." : error instanceof Error ? error.message : "Something went wrong.";
  return (
    <div className="note note-bad" role="alert">
      <p>{text}</p>
      {onRetry !== undefined && !gone && <Button onClick={onRetry}>Try again</Button>}
    </div>
  );
}

export const Empty = ({ title, children }: { title: string; children?: ReactNode }) => (
  <div className="empty">
    <p className="empty-title">{title}</p>
    {children}
  </div>
);

export function Center({ title, children }: { title: string; children: ReactNode }) {
  useTitle(title);
  return (
    <main className="center">
      <h1>{title}</h1>
      {children}
    </main>
  );
}

export function useTitle(title: string): void {
  useEffect(() => {
    document.title = title === "CommerceOS" ? title : `${title} · CommerceOS`;
  }, [title]);
}

export function Amount({ minor, currency, code = true }: { minor: string | bigint; currency: string; code?: boolean }) {
  return (
    <span className="amount">
      {formatMinor(minor, currency)}
      {code && <span className="currency"> {currency}</span>}
    </span>
  );
}

export function Time({ at, zone, day = false }: { at: string; zone?: string | undefined; day?: boolean }) {
  // A plain date has no zone to convert: it is shown as it is.
  const plain = /^\d{4}-\d{2}-\d{2}$/.test(at);
  const text = new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    ...(day || plain ? {} : { timeStyle: "short" as const }),
    ...(plain ? { timeZone: "UTC" } : zone === undefined ? {} : { timeZone: zone }),
  }).format(new Date(at));
  return (
    <time dateTime={at} title={plain ? undefined : `${zone ?? "Your time zone"} (${new Date(at).toISOString()})`}>
      {text}
    </time>
  );
}

export const Tag = ({ tone, children }: { tone?: "good" | "warn" | "bad" | "info" | undefined; children: ReactNode }) => <span className={`tag${tone === undefined ? "" : ` tag-${tone}`}`}>{children}</span>;

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | undefined; children: (props: { id: string; "aria-describedby"?: string; "aria-invalid"?: true }) => ReactNode }) {
  const id = useId();
  const described = [hint === undefined ? "" : `${id}-hint`, error === undefined ? "" : `${id}-error`].filter(Boolean).join(" ");
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint !== undefined && (
        <p className="hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {children({ id, ...(described === "" ? {} : { "aria-describedby": described }), ...(error === undefined ? {} : { "aria-invalid": true as const }) })}
      {error !== undefined && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

/** A modal on the browser's own dialog: focus stays inside, Escape closes, focus returns after. */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    const before = document.activeElement;
    d?.showModal();
    return () => {
      d?.close();
      if (before instanceof HTMLElement) {
        before.focus();
      }
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-head">
        <h2 id={id}>{title}</h2>
        <Button className="plain" onClick={onClose} aria-label="Close">
          ✕
        </Button>
      </div>
      {children}
    </dialog>
  );
}

/**
 * A write. Whatever happens, what is on screen is read again: after a success it changed, after a
 * conflict somebody else changed it, and after a lost answer nobody knows.
 */
export function useAction<V, R>(fn: (v: V) => Promise<R>, opts: { done?: (r: R, v: V) => void; said?: string } = {}) {
  const cache = useQueryClient();
  return useMutation<R, Error, V>({
    mutationFn: fn,
    retry: false,
    onSuccess: (r, v) => {
      if (opts.said !== undefined) {
        say(opts.said);
      }
      opts.done?.(r, v);
    },
    onSettled: () => cache.invalidateQueries({ refetchType: "active" }),
  });
}

/**
 * The version an edit is based on: the one that was there when it began, so a change somebody made
 * meanwhile is refused and shown, not written over. Once it was shown, the edit goes on from that one.
 */
export function useBase<V>(began: V, field: string): { base: V; refused: (e: Error) => void } {
  const [base, set] = useState(began);
  return {
    base,
    refused: (e) => {
      if (e instanceof Problem && e.code === "version_conflict" && field in e.extra) {
        set(e.extra[field] as V);
      }
    },
  };
}

export function ActionError({ error }: { error: Error | null }) {
  if (error === null) {
    return null;
  }
  const conflict = error instanceof Problem && error.code === "version_conflict";
  return (
    <p className="note note-bad" role="alert">
      {conflict ? "Somebody changed this while you were looking at it. It now shows the latest: check it, then try again." : error.message}
    </p>
  );
}

/** Shows what is missing in a form and goes to the first of it. */
export function showMissing(form: HTMLElement, show: () => void): void {
  flushSync(show);
  form.querySelector<HTMLElement>("[aria-invalid], [data-missing]")?.focus();
}

/** Lets the arrow keys, j and k move between the rows' links while one of them has the focus. */
export function rowKeys(e: KeyboardEvent<HTMLElement>): void {
  if (e.altKey || e.ctrlKey || e.metaKey || !(e.target instanceof HTMLElement) || !e.target.matches("[data-row]")) {
    return;
  }
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-row]")];
  const at = rows.indexOf(e.target);
  const to = { ArrowDown: at + 1, j: at + 1, ArrowUp: at - 1, k: at - 1, Home: 0, End: rows.length - 1 }[e.key];
  if (to !== undefined && rows[to] !== undefined) {
    e.preventDefault();
    rows[to].focus();
  }
}

/**
 * A key for a write that may be repeated: the same content keeps its key, so a retry is not a second one.
 * Where the same may be meant twice, say spent() once the answer is there. Never tell the two apart by
 * what a fresh read shows: after a lost answer that shows the first one, and the retry would be a second.
 */
export function useIdempotencyKey(): ((content: unknown) => string) & { spent: () => void } {
  const last = useRef<{ content: string; key: string }>(undefined);
  const keyFor = (content: unknown): string => {
    const c = JSON.stringify(content);
    if (last.current?.content !== c) {
      last.current = { content: c, key: crypto.randomUUID() };
    }
    return last.current.key;
  };
  return Object.assign(keyFor, {
    spent: () => {
      last.current = undefined;
    },
  });
}
