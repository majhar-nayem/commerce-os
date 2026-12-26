// For people who do not see the page change: results said aloud in one place, and the keyboard's
// place kept when the control it was on is gone.
import { useEffect, useRef, useState, type RefObject } from "react";

const listeners = new Set<(text: string) => void>();

/** Says something once to a screen reader. For what happened, not for what is merely there. */
export const say = (text: string): void => listeners.forEach((l) => l(text));

/** Says a text when what it is about changes (the text itself, unless told otherwise), not when the page opens with it. */
export function useSaid(text: string | undefined, about = text): void {
  const last = useRef<string>(undefined);
  useEffect(() => {
    if (text === undefined) {
      return;
    }
    if (last.current !== undefined && last.current !== about) {
      say(text);
    }
    last.current = about;
  }, [text, about]);
}

/** Always on the page: a live region that arrives already filled is often not read. */
export function Announcer() {
  const [said, setSaid] = useState({ text: "", n: 0 });
  useEffect(() => {
    const l = (text: string) => setSaid((s) => ({ text, n: s.n + 1 }));
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return (
    <div className="sr" role="status">
      <p key={said.n}>{said.text}</p>
    </div>
  );
}

/**
 * When the focused control goes (a button that did its work, a form that closed), the browser puts
 * the focus back at the top of the page. This puts it on the heading of the part it was in.
 */
export function useFocusKept(root: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = root.current;
    if (el === null) {
      return;
    }
    let path: HTMLElement[] = [];
    const into = (e: FocusEvent) => {
      path = [];
      for (let n = e.target as HTMLElement | null; n !== null; n = n === el ? null : n.parentElement) {
        path.push(n);
      }
    };
    const out = (e: FocusEvent) => {
      // Left on purpose, for another place or for none: then there is nothing to keep.
      const left = e.target as HTMLElement;
      queueMicrotask(() => {
        if (left.isConnected && document.activeElement !== left && path[0] === left) {
          path = [];
        }
      });
    };
    const watch = new MutationObserver(() => {
      if (path.length === 0 || path[0]?.isConnected === true || (document.activeElement !== document.body && document.activeElement !== null)) {
        return;
      }
      const part = path.find((n) => n.isConnected && (n === el || n.matches("dialog, section, main")));
      path = [];
      const to = part?.querySelector<HTMLElement>("h1, h2") ?? el;
      to.tabIndex = -1;
      to.focus({ preventScroll: true });
    });
    el.addEventListener("focusin", into);
    el.addEventListener("focusout", out);
    watch.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("focusin", into);
      el.removeEventListener("focusout", out);
      watch.disconnect();
    };
  }, [root]);
}
