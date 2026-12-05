/**
 * Any path the router doesn't know (a stale bookmark, a typo).
 */
import { Empty, Page } from "../components/ui";

export function NotFoundPage() {
  return (
    <Page>
      <Empty icon="search" title="Nothing here">
        This page doesn't exist.{" "}
        <a href="/" class="text-cyan underline-offset-4 hover:underline">
          Go to the library
        </a>
      </Empty>
    </Page>
  );
}
