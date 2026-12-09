/**
 * The web app's root: loads the signed-in user, then renders the router
 * inside the app frame (navigation, mini player, Now Playing).
 *
 * Routing is client-side (preact-iso). The Worker's asset config falls back
 * to index.html for unknown paths, so deep links and reloads work. Links to
 * /api/ and /cdn-cgi/ (the OpenAPI document, Access sign-out) are outside the
 * router's scope and load as normal pages.
 */
import { useEffect, useState } from "preact/hooks";
import { LocationProvider, Route, Router, useLocation } from "preact-iso";
import { Shell } from "./components/shell";
import { ErrorState } from "./components/ui";
import { noteNavigation } from "./lib/nav";
import { loadSession } from "./lib/session";
import { AddPodcastPage } from "./pages/add-podcast";
import { BrowsePage, PersonPage, SeriesPage } from "./pages/browse";
import { DevicesPage } from "./pages/devices";
import { EditItemPage } from "./pages/edit-item";
import { BooksHome, PodcastsHome } from "./pages/home";
import { IngestPage } from "./pages/ingest";
import { ItemPage } from "./pages/item";
import { NotFoundPage } from "./pages/not-found";
import { PeoplePage } from "./pages/people";
import { SearchPage } from "./pages/search";
import { SettingsPage } from "./pages/settings";
import { StatsPage } from "./pages/stats";
import { UploadPage } from "./pages/upload";
import { installPlayerIntegrations, restoreLastPlayed } from "./player/player";

/** Hrefs the client router handles: everything except the API and Cloudflare's /cdn-cgi/. */
const ROUTER_SCOPE = /^\/(?!api\/|cdn-cgi\/)/;

type Startup = { state: "loading" } | { state: "ready" } | { state: "failed"; error: unknown };

export function App() {
  const [startup, setStartup] = useState<Startup>({ state: "loading" });

  const start = () => {
    setStartup({ state: "loading" });
    loadSession()
      .then(() => {
        setStartup({ state: "ready" });
        // Bring back the paused book from last time (needs the session first).
        void restoreLastPlayed();
      })
      .catch((error: unknown) => setStartup({ state: "failed", error }));
  };

  useEffect(() => {
    installPlayerIntegrations();
    start();
  }, []);

  if (startup.state === "loading") return <Splash />;
  if (startup.state === "failed") {
    return (
      <div class="grid min-h-dvh place-items-center p-6">
        <div class="w-full max-w-md">
          <ErrorState error={startup.error} onRetry={start} />
        </div>
      </div>
    );
  }

  return (
    <LocationProvider scope={ROUTER_SCOPE}>
      <NavigationTracker />
      <Shell>
        <Router>
          <Route path="/" component={BooksHome} />
          <Route path="/podcasts" component={PodcastsHome} />
          <Route path="/podcasts/add" component={AddPodcastPage} />
          <Route path="/browse" component={BrowsePage} />
          <Route path="/search" component={SearchPage} />
          <Route path="/item/:id" component={ItemPage} />
          <Route path="/item/:id/edit" component={EditItemPage} />
          <Route path="/person/:id" component={PersonPage} />
          <Route path="/series/:id" component={SeriesPage} />
          <Route path="/stats" component={StatsPage} />
          <Route path="/settings" component={SettingsPage} />
          <Route path="/settings/devices" component={DevicesPage} />
          <Route path="/settings/ingest" component={IngestPage} />
          <Route path="/settings/people" component={PeoplePage} />
          <Route path="/upload" component={UploadPage} />
          <Route default component={NotFoundPage} />
        </Router>
      </Shell>
    </LocationProvider>
  );
}

/**
 * Number history entries on every URL change (path or query), so Back
 * buttons know whether they'd stay in the app (see lib/nav.ts).
 */
function NavigationTracker() {
  const { url } = useLocation();
  useEffect(() => noteNavigation(), [url]);
  return null;
}

/** The Aura mark, breathing, while /me loads. */
function Splash() {
  return (
    <div class="grid min-h-dvh place-items-center" role="status" aria-label="Loading">
      <img src="/logo.webp" alt="" width={96} height={96} class="size-24 motion-safe:animate-pulse" />
    </div>
  );
}
