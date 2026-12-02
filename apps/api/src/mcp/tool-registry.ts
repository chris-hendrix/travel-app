import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import { incrementRateLimitCounter } from "@/db/rate-limit-counter.js";
import type { AppDatabase } from "@/types/index.js";

export type McpScope = "journiful:read" | "journiful:write";

/** The only Fastify services the MCP tool handlers are allowed to use. */
export interface McpToolApp {
  db: AppDatabase;
  controlDb: AppDatabase;
  log: FastifyInstance["log"];
  config: Pick<FastifyInstance["config"], "FRONTEND_URL" | "GOOGLE_MAPS_API_KEY">;
  tripService: FastifyInstance["tripService"];
  eventService: FastifyInstance["eventService"];
  accommodationService: FastifyInstance["accommodationService"];
  memberTravelService: FastifyInstance["memberTravelService"];
  savedPlaceService: FastifyInstance["savedPlaceService"];
  permissionsService: FastifyInstance["permissionsService"];
  mutualsService: FastifyInstance["mutualsService"];
  placeCache: FastifyInstance["placeCache"];
  invitationService: FastifyInstance["invitationService"];
  flightService: FastifyInstance["flightService"];
  isReviewer: boolean;
  /** Current reviewer credential binding; set only by the authenticated server runtime. */
  reviewerRevision?: string | null;
  reviewerClientId?: string | null;
  mcpOAuth?: Pick<NonNullable<FastifyInstance["mcpOAuth"]>, "issuer">;
}

export interface McpToolContext {
  app: McpToolApp;
  userId: string;
  clientId: string;
  grantId: string;
  accountType: "user" | "reviewer";
}

interface ToolOptions<Schema extends z.ZodObject> {
  title: string;
  description: string;
  inputSchema: Schema;
  annotations: ToolAnnotations;
  scope: McpScope;
}

interface ToolResult {
  summary: string;
  data: Record<string, unknown>;
}

const MCP_WRITE_LIMIT = 30;
const MCP_WRITE_WINDOW_MS = 60_000;

export class McpToolError extends Error {
  constructor(readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export class McpToolRegistry {
  private readonly toolScopes = new Map<string, McpScope>();

  constructor(
    private readonly server: McpServer,
    private readonly request: FastifyRequest,
    private readonly context: McpToolContext,
    private readonly scopes: readonly string[],
  ) {}

  register<Schema extends z.ZodObject>(
    name: string,
    { scope, ...options }: ToolOptions<Schema>,
    handler: (input: z.output<Schema>, context: McpToolContext) => Promise<ToolResult>,
  ): void {
    this.toolScopes.set(name, scope);

    // Keep the transport's caller context out of the tool's input schema.
    this.server.registerTool(name, {
      ...options,
      inputSchema: options.inputSchema as z.ZodObject,
    }, async (input): Promise<CallToolResult> => {
      try {
        if (!this.scopes.includes(scope)) {
          throw new McpToolError("INSUFFICIENT_SCOPE", "Reconnect Journiful with the required access.");
        }

        // The SDK validates the JSON Schema advertised to clients, but that
        // representation cannot carry Zod defaults, transforms, or refinements.
        // Parse the original schema here so tool calls keep the same behavior
        // as the REST API schemas.
        const parsedInput = options.inputSchema.parse(input);
        if (scope === "journiful:write") {
          const budget = await incrementRateLimitCounter(
            this.context.app.db,
            `mcp:write:${this.context.userId}`,
            MCP_WRITE_WINDOW_MS,
          );
          if (budget.current > MCP_WRITE_LIMIT) {
            const retryAfterSeconds = Math.max(1, Math.ceil(budget.ttl / 1000));
            throw new McpToolError(
              "MCP_WRITE_RATE_LIMITED",
              `Journiful write limit reached. Try again in ${retryAfterSeconds} seconds.`,
              { retryAfterSeconds },
            );
          }
        }
        const { summary, data } = await handler(parsedInput, this.context);
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: data,
        };
      } catch (error) {
        return this.toolError(name, error);
      }
    });
  }

  missingScopeForRequest(body: unknown): McpScope | undefined {
    const call = CallToolRequestSchema.safeParse(body);
    if (!call.success) return undefined;

    const scope = this.toolScopes.get(call.data.params.name);
    return scope && !this.scopes.includes(scope) ? scope : undefined;
  }

  private toolError(tool: string, error: unknown): CallToolResult {
    if (error instanceof McpToolError) {
      return errorResult(error.code, error.message, error.details);
    }
    if (
      error instanceof Error &&
      "statusCode" in error &&
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 && error.statusCode < 500 &&
      "code" in error && typeof error.code === "string"
    ) {
      return errorResult(error.code, error.message);
    }

    // Error objects may embed queries, parameters, or input values.
    this.context.app.log.error({ tool, requestId: this.request.id }, "Journiful MCP tool failed");
    return errorResult("INTERNAL_SERVER_ERROR", "Journiful could not complete this request.");
  }
}

function errorResult(code: string, message: string, details?: Record<string, unknown>): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: { error: { code, message, ...details } },
  };
}
