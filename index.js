import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { google } from "googleapis";
import { OAuth2Client } from "google-auth-library";
import http from "node:http";
import fs from "node:fs";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CREDENTIALS_PATH = process.env.GOOGLE_OAUTH_CREDENTIALS ?? "/config/gcp-oauth.keys.json";
const TOKENS_PATH = process.env.GOOGLE_TOKENS_PATH ?? "/config/tokens.json";
const HTTP_PORT = parseInt(process.env.HTTP_PORT ?? "3000", 10);

// ---------------------------------------------------------------------------
// OAuth2 client — reads credentials + tokens from disk, auto-refreshes
// ---------------------------------------------------------------------------

function loadCredentials() {
  const raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, "utf-8"));
  // Support both "installed" (desktop) and "web" key types
  const creds = raw.installed ?? raw.web;
  if (!creds) throw new Error(`No 'installed' or 'web' key in ${CREDENTIALS_PATH}`);
  return creds;
}

function loadTokens() {
  const raw = JSON.parse(fs.readFileSync(TOKENS_PATH, "utf-8"));
  // Support both flat tokens and the @cocal/google-calendar-mcp nested format { normal: { ... } }
  if (raw.access_token ?? raw.refresh_token) return raw;
  const nested = raw.normal ?? raw.default ?? Object.values(raw)[0];
  if (!nested?.refresh_token) throw new Error(`No recognisable token structure in ${TOKENS_PATH}`);
  return nested;
}

function persistTokens(tokens) {
  try {
    const existing = JSON.parse(fs.readFileSync(TOKENS_PATH, "utf-8"));
    // Preserve the nested format if it was there
    const isNested = !existing.access_token && !existing.refresh_token;
    if (isNested) {
      const key = Object.keys(existing)[0];
      fs.writeFileSync(TOKENS_PATH, JSON.stringify({ [key]: tokens }, null, 2));
    } else {
      fs.writeFileSync(TOKENS_PATH, JSON.stringify(tokens, null, 2));
    }
  } catch {
    // Non-fatal — next startup will re-require re-auth if token expired
  }
}

function createOAuthClient() {
  const creds = loadCredentials();
  const client = new OAuth2Client(creds.client_id, creds.client_secret, creds.redirect_uris[0]);
  const tokens = loadTokens();
  client.setCredentials(tokens);
  // Persist refreshed tokens so we don't re-auth unnecessarily
  client.on("tokens", (fresh) => {
    const merged = { ...tokens, ...fresh };
    persistTokens(merged);
  });
  return client;
}

const auth = createOAuthClient();
const calendar = google.calendar({ version: "v3", auth });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Convert any date/datetime value from the API into an ISO string */
function toIso(dateOrDatetime) {
  return dateOrDatetime?.dateTime ?? dateOrDatetime?.date ?? null;
}

function formatEvent(e) {
  return {
    id: e.id,
    summary: e.summary ?? "(no title)",
    start: toIso(e.start),
    end: toIso(e.end),
    allDay: Boolean(e.start?.date),
    location: e.location ?? null,
    description: e.description ?? null,
    status: e.status ?? null,
    organizer: e.organizer?.email ?? null,
    attendees: (e.attendees ?? []).map((a) => ({
      email: a.email,
      self: a.self ?? false,
      response: a.responseStatus ?? null,
    })),
    htmlLink: e.htmlLink ?? null,
  };
}

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

function createServer() {
  const s = new McpServer({ name: "mcp-server-google-calendar", version: "1.0.0" });

  // ------------------------------------------------------------------
  // list_calendars
  // ------------------------------------------------------------------
  s.tool(
    "list_calendars",
    "List all calendars accessible to the authenticated Google account.",
    {},
    async () => {
      const res = await calendar.calendarList.list({ maxResults: 250 });
      const items = (res.data.items ?? []).map((c) => ({
        id: c.id,
        summary: c.summary,
        primary: c.primary ?? false,
        accessRole: c.accessRole,
        timeZone: c.timeZone ?? null,
      }));
      return { content: [{ type: "text", text: JSON.stringify(items, null, 2) }] };
    },
  );

  // ------------------------------------------------------------------
  // list_events
  // ------------------------------------------------------------------
  s.tool(
    "list_events",
    "List calendar events within a time range. Returns events sorted by start time.",
    {
      calendarId: z
        .string()
        .optional()
        .default("primary")
        .describe("Calendar ID to query. Defaults to 'primary'."),
      timeMin: z
        .string()
        .describe("Start of the time range in ISO 8601 format (e.g. 2026-04-10T00:00:00Z)."),
      timeMax: z
        .string()
        .describe("End of the time range in ISO 8601 format (e.g. 2026-04-11T00:00:00Z)."),
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(2500)
        .optional()
        .default(50)
        .describe("Maximum number of events to return (1-2500). Defaults to 50."),
      singleEvents: z
        .boolean()
        .optional()
        .default(true)
        .describe("Expand recurring events into individual instances. Defaults to true."),
    },
    async ({ calendarId, timeMin, timeMax, maxResults, singleEvents }) => {
      const res = await calendar.events.list({
        calendarId,
        timeMin,
        timeMax,
        maxResults,
        singleEvents,
        orderBy: singleEvents ? "startTime" : "updated",
      });
      const events = (res.data.items ?? []).map(formatEvent);
      return { content: [{ type: "text", text: JSON.stringify(events, null, 2) }] };
    },
  );

  // ------------------------------------------------------------------
  // search_events
  // ------------------------------------------------------------------
  s.tool(
    "search_events",
    "Full-text search across calendar events. Searches summary, description, location, and attendees.",
    {
      query: z.string().describe("Free-text search query."),
      calendarId: z
        .string()
        .optional()
        .default("primary")
        .describe("Calendar ID to search. Defaults to 'primary'."),
      timeMin: z
        .string()
        .optional()
        .describe("Restrict results to events starting at or after this ISO 8601 datetime."),
      timeMax: z
        .string()
        .optional()
        .describe("Restrict results to events starting before this ISO 8601 datetime."),
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(250)
        .optional()
        .default(25)
        .describe("Maximum number of results (1-250). Defaults to 25."),
    },
    async ({ query, calendarId, timeMin, timeMax, maxResults }) => {
      const res = await calendar.events.list({
        calendarId,
        q: query,
        timeMin,
        timeMax,
        maxResults,
        singleEvents: true,
        orderBy: "startTime",
      });
      const events = (res.data.items ?? []).map(formatEvent);
      return { content: [{ type: "text", text: JSON.stringify(events, null, 2) }] };
    },
  );

  // ------------------------------------------------------------------
  // get_event
  // ------------------------------------------------------------------
  s.tool(
    "get_event",
    "Get the full details of a specific calendar event by ID.",
    {
      calendarId: z
        .string()
        .optional()
        .default("primary")
        .describe("Calendar ID. Defaults to 'primary'."),
      eventId: z.string().describe("The event ID."),
    },
    async ({ calendarId, eventId }) => {
      const res = await calendar.events.get({ calendarId, eventId });
      return { content: [{ type: "text", text: JSON.stringify(formatEvent(res.data), null, 2) }] };
    },
  );

  // ------------------------------------------------------------------
  // get_freebusy
  // ------------------------------------------------------------------
  s.tool(
    "get_freebusy",
    "Query free/busy information for one or more calendars within a time range.",
    {
      timeMin: z.string().describe("Start of the query range in ISO 8601 format."),
      timeMax: z.string().describe("End of the query range in ISO 8601 format."),
      calendarIds: z
        .array(z.string())
        .optional()
        .default(["primary"])
        .describe("List of calendar IDs to check. Defaults to ['primary']."),
    },
    async ({ timeMin, timeMax, calendarIds }) => {
      const res = await calendar.freebusy.query({
        requestBody: {
          timeMin,
          timeMax,
          items: calendarIds.map((id) => ({ id })),
        },
      });
      return { content: [{ type: "text", text: JSON.stringify(res.data.calendars ?? {}, null, 2) }] };
    },
  );

  return s;
}

// ---------------------------------------------------------------------------
// HTTP server — stateless streamable-HTTP transport (one per request)
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }

  if (req.url === "/mcp" || req.url?.startsWith("/mcp?")) {
    const mcpServer = createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
    });

    // Clean up on close
    res.on("close", () => transport.close().catch(() => {}));

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      process.stderr.write(`[gcal-mcp] request error: ${err}\n`);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("Internal server error");
      }
    }
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(HTTP_PORT, () => {
  process.stdout.write(`[gcal-mcp] listening on port ${HTTP_PORT}\n`);
});
