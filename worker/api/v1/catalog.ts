/**
 * Browsing the library.
 *
 *   GET /home            continue listening, next in series, recently added, new episodes
 *   GET /items           one library, filtered, sorted, paged
 *   GET /items/:id       everything about a book or show (tracks, chapters, episodes)
 *   GET /genres          genres in a library with counts
 *   GET /people/:id      an author/narrator and their books
 *   GET /series/:id      a series in reading order
 *   GET /search?q=       items (full text), people and series
 *
 * Every signed-in role can browse; summaries include the caller's progress.
 */
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  GenreListSchema,
  HomeSchema,
  IdParamSchema,
  ItemDetailSchema,
  ItemListQuerySchema,
  ItemListSchema,
  PersonDetailSchema,
  SearchResultSchema,
  SeriesDetailSchema,
} from "../../../shared/schemas";
import type { AppEnv } from "../../app";
import {
  getHome,
  getItemDetail,
  getPerson,
  getSeries,
  listGenres,
  listItems,
  searchCatalog,
} from "../../db/catalog-read";
import { notFound } from "../../lib/errors";
import { errorResponses, jsonResponse } from "./helpers";

const LibraryQuery = z.object({ library: z.enum(["books", "podcasts"]).default("books") });

const homeRoute = createRoute({
  method: "get",
  path: "/home",
  tags: ["Library"],
  summary: "Home screen shelves",
  responses: { 200: jsonResponse(HomeSchema, "Shelves"), ...errorResponses },
});

const listRoute = createRoute({
  method: "get",
  path: "/items",
  tags: ["Library"],
  summary: "Browse a library",
  request: { query: ItemListQuerySchema },
  responses: { 200: jsonResponse(ItemListSchema, "A page of items"), ...errorResponses },
});

const detailRoute = createRoute({
  method: "get",
  path: "/items/{id}",
  tags: ["Library"],
  summary: "One book or podcast with tracks, chapters and episodes",
  request: { params: IdParamSchema },
  responses: { 200: jsonResponse(ItemDetailSchema, "The item"), ...errorResponses },
});

const genresRoute = createRoute({
  method: "get",
  path: "/genres",
  tags: ["Library"],
  summary: "Genres in a library",
  request: { query: LibraryQuery },
  responses: { 200: jsonResponse(GenreListSchema, "Genres with item counts"), ...errorResponses },
});

const personRoute = createRoute({
  method: "get",
  path: "/people/{id}",
  tags: ["Library"],
  summary: "An author or narrator and their books",
  request: { params: IdParamSchema },
  responses: { 200: jsonResponse(PersonDetailSchema, "The person"), ...errorResponses },
});

const seriesRoute = createRoute({
  method: "get",
  path: "/series/{id}",
  tags: ["Library"],
  summary: "A series in reading order",
  request: { params: IdParamSchema },
  responses: { 200: jsonResponse(SeriesDetailSchema, "The series"), ...errorResponses },
});

const searchRoute = createRoute({
  method: "get",
  path: "/search",
  tags: ["Library"],
  summary: "Search titles, people, series and descriptions",
  request: {
    query: z.object({
      q: z.string().trim().min(1).max(200),
      library: z.enum(["books", "podcasts"]).optional(),
    }),
  },
  responses: { 200: jsonResponse(SearchResultSchema, "Matches"), ...errorResponses },
});

export function registerCatalogRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(homeRoute, async (c) => c.json(await getHome(c.env.DB, c.var.auth.user.id), 200));

  app.openapi(listRoute, async (c) => c.json(await listItems(c.env.DB, c.var.auth.user.id, c.req.valid("query")), 200));

  app.openapi(detailRoute, async (c) => {
    const detail = await getItemDetail(c.env.DB, c.var.auth.user.id, c.req.valid("param").id);
    if (!detail) throw notFound("Item");
    return c.json(detail, 200);
  });

  app.openapi(genresRoute, async (c) =>
    c.json({ genres: await listGenres(c.env.DB, c.req.valid("query").library) }, 200),
  );

  app.openapi(personRoute, async (c) => {
    const person = await getPerson(c.env.DB, c.var.auth.user.id, c.req.valid("param").id);
    if (!person) throw notFound("Person");
    return c.json(person, 200);
  });

  app.openapi(seriesRoute, async (c) => {
    const series = await getSeries(c.env.DB, c.var.auth.user.id, c.req.valid("param").id);
    if (!series) throw notFound("Series");
    return c.json(series, 200);
  });

  app.openapi(searchRoute, async (c) => {
    const { q, library } = c.req.valid("query");
    return c.json(await searchCatalog(c.env.DB, c.var.auth.user.id, q, library), 200);
  });
}
