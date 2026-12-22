import { createInterface } from "node:readline";
import {
  KOLID_MCP_TOOLS,
  invokeKolidMcpTool,
  type KolidMcpToolName,
  type McpServerContext,
} from "./server.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null | undefined;
  method: string;
  params?: Record<string, unknown> | undefined;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
  };
}

const TOOL_SCHEMAS: Record<KolidMcpToolName, Record<string, unknown>> = {
  kolid_explore: {
    type: "object",
    properties: {
      query: { type: "string", description: "Symbol names, Class.method, URIs, or a question that contains them" },
      filePath: { type: "string", description: "Relative path to return File API Skeleton" },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      maxChars: { type: "integer", minimum: 1000, maximum: 60000, description: "Size limit of the answer (default 16000)" },
    },
  },
  kolid_impact: {
    type: "object",
    required: ["target"],
    properties: {
      target: { type: "string", description: "Symbol URI or symbol name" },
      maxDepth: { type: "integer", minimum: 1, maximum: 8 },
    },
  },
  kolid_diff: {
    type: "object",
    properties: {},
  },
  kolid_check: {
    type: "object",
    properties: {},
  },
  kolid_status: {
    type: "object",
    properties: {
      coverage: {
        type: "boolean",
        description: "Include 3-layer honest project coverage and worktree sync diagnostics",
      },
    },
  },
};

const VALID_TOOL_NAMES = new Set<string>(KOLID_MCP_TOOLS.map((t) => t.name));

/**
 * Pure JSON-RPC 2.0 message handler for Kolid's 5-tool Stateless MCP server.
 */
export function handleMcpJsonRpcRequest(
  ctx: McpServerContext,
  req: JsonRpcRequest,
): JsonRpcResponse | undefined {
  // Notifications have no id and expect no response
  if (req.id === undefined) {
    return undefined;
  }

  const id = req.id;

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: "kolid-mcp",
          version: "0.1.0",
        },
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: KOLID_MCP_TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: TOOL_SCHEMAS[t.name],
          annotations: { readOnlyHint: true },
        })),
      },
    };
  }

  if (req.method === "tools/call") {
    const params = req.params ?? {};
    const name = params["name"];
    const args =
      typeof params["arguments"] === "object" && params["arguments"] !== null
        ? (params["arguments"] as Record<string, unknown>)
        : {};

    if (typeof name !== "string" || !VALID_TOOL_NAMES.has(name)) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown MCP tool: ${String(name)}` },
      };
    }

    try {
      const outcome = invokeKolidMcpTool(ctx, name as KolidMcpToolName, args);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: outcome.text }],
          structuredContent: outcome.structuredContent,
          isError: outcome.isError === true,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

export type McpContextResolver = () => McpServerContext | Promise<McpServerContext>;

/**
 * Resolves the store context per tool call, so a long-lived server never answers from a stale
 * overlay. Other methods never read the context and skip that work.
 */
export async function handleMcpRequest(
  resolveContext: McpContextResolver,
  req: JsonRpcRequest,
): Promise<JsonRpcResponse | undefined> {
  if (req.method !== "tools/call" || req.id === undefined) {
    return handleMcpJsonRpcRequest({ worktreeRoot: "", baseDbPath: "" }, req);
  }
  let ctx: McpServerContext;
  try {
    ctx = await resolveContext();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: `Error: ${msg}` }], isError: true },
    };
  }
  return handleMcpJsonRpcRequest(ctx, req);
}

/**
 * Start a line-delimited JSON-RPC 2.0 stdio MCP server (`kolid mcp`).
 * Resolves once stdin closes and every queued request is answered.
 */
export function startMcpStdioServer(resolveContext: McpContextResolver): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // Requests are answered one at a time, in arrival order.
    let queue: Promise<void> = Promise.resolve();
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    let settled = false;

    const cleanup = () => {
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rl.close();
      reject(err);
    };

    const onEnd = () => {
      rl.close();
    };

    const onError = (err: Error) => {
      fail(err);
    };

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(trimmed) as JsonRpcRequest;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const errResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `Parse error: ${msg}` },
        };
        process.stdout.write(JSON.stringify(errResp) + "\n");
        return;
      }

      queue = queue
        .then(async () => {
          const response = await handleMcpRequest(resolveContext, parsed);
          if (response !== undefined) {
            process.stdout.write(JSON.stringify(response) + "\n");
          }
        })
        .catch(fail);
    });

    rl.once("close", () => void queue.then(finish));
    rl.once("error", fail);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
  });
}
