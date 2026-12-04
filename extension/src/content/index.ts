import { createSiteAdapter } from "../adapters/adapterRegistry";
import { ImmersionSession } from "./immersionSession";

declare global {
  interface Window {
    __kotoImmerseSession?: ImmersionSession;
  }
}

if (!window.__kotoImmerseSession) {
  const session = new ImmersionSession(createSiteAdapter());
  window.__kotoImmerseSession = session;
  void session.start();
} else {
  window.__kotoImmerseSession.rescan();
}
