import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { Navigate, NavLink, Outlet, Route, Routes, useLocation, useNavigate, useParams } from "react-router";
import { Announcer, useFocusKept } from "./announce.js";
import { MerchantContext } from "./merchant.js";
import { ExceptionPage } from "./pages/exception.js";
import { Exceptions } from "./pages/exceptions.js";
import { Invite } from "./pages/invite.js";
import { RunPage } from "./pages/run.js";
import { Runs } from "./pages/runs.js";
import { Settings } from "./pages/settings.js";
import type { Merchant } from "./types.js";
import { SessionGate, signOut, useSession } from "./session.js";
import { ActionError, Button, Center, Empty, useAction, useTitle } from "./ui.js";

export function App() {
  return (
    <Boundary>
      <Routes>
        <Route path="/invite" element={<Invite />} />
        <Route
          element={
            <SessionGate>
              <Shell />
            </SessionGate>
          }
        >
          <Route path="/" element={<Home />} />
          <Route path="/m/:merchant" element={<MerchantPages />}>
            <Route index element={<Navigate to="exceptions" replace />} />
            <Route path="exceptions" element={<Exceptions />} />
            <Route path="exceptions/:id" element={<ExceptionPage />} />
            <Route path="reconciliation" element={<Runs />} />
            <Route path="runs/:id" element={<RunPage />} />
            <Route path="*" element={<NotFound />} />
          </Route>
          <Route path="/settings/*" element={<Settings />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </Boundary>
  );
}

const LAST = "commerceos.merchant";

function Home() {
  const { merchants, me } = useSession();
  const last = localStorage.getItem(LAST);
  const m = merchants.find((x) => x.id === last) ?? merchants[0];
  if (m !== undefined) {
    return <Navigate to={`/m/${m.id}/exceptions`} replace />;
  }
  return (
    <main>
      <Empty title={me.roles.length === 0 ? "You have no role yet." : "There are no merchants yet."}>
        <p>{me.roles.length === 0 ? "Ask an admin of this workspace to give you one." : "Add the first one in Settings."}</p>
      </Empty>
    </main>
  );
}

function MerchantPages() {
  const { merchant: id } = useParams();
  const { merchants } = useSession();
  const m = merchants.find((x) => x.id === id);
  useEffect(() => {
    if (m !== undefined) {
      localStorage.setItem(LAST, m.id);
    }
  }, [m]);
  return m === undefined ? (
    <NotFound />
  ) : (
    <MerchantContext key={m.id} value={m}>
      <Outlet />
    </MerchantContext>
  );
}

function NotFound() {
  useTitle("Not found");
  return (
    <main>
      <h1>There is nothing here</h1>
      <p>The page does not exist, or you have no access to it.</p>
    </main>
  );
}

/** Chosen first and opened with the button: arrow keys on a select would open every one on the way. */
function MerchantSwitch({ merchants, current }: { merchants: Merchant[]; current: Merchant }) {
  const navigate = useNavigate();
  const [chosen, choose] = useState(current.id);
  return (
    <form
      className="merchant"
      onSubmit={(e) => {
        e.preventDefault();
        void navigate(`/m/${chosen}/exceptions`);
      }}
    >
      <label>
        <span className="sr">Merchant</span>
        <select value={chosen} onChange={(e) => choose(e.target.value)}>
          {merchants.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>{" "}
      <Button type="submit">Open</Button>
    </form>
  );
}

function Shell() {
  const { me, merchants } = useSession();
  const { pathname } = useLocation();
  const out = useAction(signOut);
  const inURL = /^\/m\/([^/]+)/.exec(pathname)?.[1];
  const current = merchants.find((m) => m.id === inURL) ?? merchants.find((m) => m.id === localStorage.getItem(LAST)) ?? merchants[0];
  const content = useRef<HTMLDivElement>(null);
  const shown = useRef(pathname);
  useFocusKept(content);
  useEffect(() => {
    // A new page: a screen reader and the keyboard start at its content, not at the old link.
    if (shown.current !== pathname) {
      shown.current = pathname;
      content.current?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }, [pathname]);
  return (
    <div className="shell">
      <Announcer />
      <a className="skip" href="#content">
        Skip to the content
      </a>
      <header className="top">
        <p className="brand">
          <img src="/favicon.svg" alt="" width="24" height="24" /> {me.tenant.name}
        </p>
        {merchants.length > 1 && current !== undefined && <MerchantSwitch key={current.id} merchants={merchants} current={current} />}
        {merchants.length === 1 && <p className="merchant">{current?.name}</p>}
        <nav aria-label="Main">
          {current !== undefined && (
            <>
              <NavLink to={`/m/${current.id}/exceptions`}>Exceptions</NavLink>
              <NavLink to={`/m/${current.id}/reconciliation`} className={({ isActive }) => (isActive || pathname.includes("/runs/") ? "active" : "")}>
                Reconciliation
              </NavLink>
            </>
          )}
          <NavLink to="/settings">Settings</NavLink>
        </nav>
        <div className="person">
          <span>{me.principal.display_name ?? me.principal.email}</span>
          <Button className="plain" busy={out.isPending} onClick={() => out.mutate(undefined)}>
            Sign out
          </Button>
        </div>
      </header>
      <ActionError error={out.error} />
      <div id="content" ref={content} tabIndex={-1}>
        <Outlet />
      </div>
    </div>
  );
}

/** The last resort: a mistake in a screen shows as one, not as a blank page. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? (
      <Center title="This page stopped working">
        <p>That is a mistake in the console. Nothing you sent was lost by it.</p>
        <Button primary onClick={() => window.location.reload()}>
          Reload
        </Button>
      </Center>
    ) : (
      this.props.children
    );
  }
}
