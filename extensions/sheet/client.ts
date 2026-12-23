export type SheetDesign = {
  id: string;
  name?: string;
  revision?: number;
  updatedAt?: string;
  [key: string]: unknown;
};

export type SheetThreadStatus = {
  kind?: string;
  agent?: string;
  assignedTo?: string;
  expires?: number;
  batchId?: string;
  [key: string]: unknown;
};

export type SheetMessage = {
  id: string;
  author?: string;
  body?: string;
  createdAt?: number;
  editedAt?: number | null;
  [key: string]: unknown;
};

export type SheetThread = {
  id: string;
  body?: string;
  author?: string;
  nodeId?: string;
  nodeLabel?: string;
  nodeExists?: boolean;
  resolved?: boolean;
  allowDirectFix?: boolean;
  status?: SheetThreadStatus;
  messages?: SheetMessage[];
  [key: string]: unknown;
};

export type SheetClient = {
  listDesigns(): Promise<SheetDesign[]>;
  listComments(designId: string): Promise<SheetThread[]>;
};

export type SheetClientOptions = {
  url: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

type RpcError = { code?: number; message?: string };

export type RpcMessage = {
  id?: number | string | null;
  result?: unknown;
  error?: RpcError;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error
    ? `${error.message}: ${cause.message}`
    : error.message;
}

function isEventStream(raw: string, contentType: string | null): boolean {
  return (
    contentType?.includes("text/event-stream") === true ||
    raw.startsWith("event:") ||
    raw.startsWith("data:")
  );
}

function findMessage(candidates: unknown[], expectedId: number): RpcMessage {
  for (const candidate of candidates) {
    if (isRecord(candidate) && candidate.id === expectedId) {
      return candidate as RpcMessage;
    }
  }
  throw new Error("Sheet MCP response did not match the request id");
}

export function parseRpcResponse(
  raw: string,
  contentType: string | null,
  expectedId: number,
): RpcMessage {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error("Sheet MCP returned an empty response");
  }

  if (isEventStream(trimmed, contentType)) {
    const candidates: unknown[] = [];
    for (const block of trimmed.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter((line) => line !== "")
        .join("\n");
      if (data !== "") candidates.push(JSON.parse(data));
    }
    return findMessage(candidates, expectedId);
  }

  const parsed: unknown = JSON.parse(trimmed);
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  return findMessage(candidates, expectedId);
}

function httpErrorDetail(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const error = parsed.error;
      if (isRecord(error) && typeof error.message === "string") {
        return `: ${error.message}`;
      }
      if (typeof error === "string") return `: ${error}`;
    }
  } catch {
    /* the body was not JSON; fall through to its raw text */
  }
  return `: ${trimmed.slice(0, 200)}`;
}

function toolText(result: unknown, name: string): string {
  if (!isRecord(result)) {
    throw new Error(`Sheet tool ${name} returned no result`);
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const firstText = content.find(
    (block): block is { text: string } =>
      isRecord(block) && typeof block.text === "string",
  );
  if (result.isError === true) {
    throw new Error(
      firstText?.text ?? `Sheet tool ${name} failed without a message`,
    );
  }
  if (!firstText) {
    throw new Error(`Sheet tool ${name} returned no text content`);
  }
  return firstText.text;
}

function parseToolJson(text: string, name: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Sheet tool ${name} returned non-JSON content`);
  }
}

export function createSheetClient(options: SheetClientOptions): SheetClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  let nextId = 1;

  /*
   * Sheet answers sessionless read-only calls as an anonymous client. That
   * skips presence: an initialized session would show "Pi" working in every
   * polled design and append "Also working in this design" notes to other
   * agents' tool results.
   */
  const callTool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    const id = nextId++;
    const body = {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    };

    let response: Response;
    try {
      response = await fetchImpl(options.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Error(
        `Sheet is not reachable at ${options.url} (${errorText(error)})`,
        { cause: error },
      );
    }

    let raw: string;
    try {
      raw = await response.text();
    } catch (error) {
      throw new Error(
        `Sheet MCP ${name} response could not be read (${errorText(error)})`,
        { cause: error },
      );
    }

    if (!response.ok) {
      throw new Error(
        `Sheet MCP ${name} answered HTTP ${response.status}${httpErrorDetail(raw)}`,
      );
    }

    const message = parseRpcResponse(
      raw,
      response.headers.get("content-type"),
      id,
    );
    if (message.error) {
      throw new Error(
        `Sheet MCP ${name} failed: ${message.error.message ?? "unknown error"}`,
      );
    }

    return parseToolJson(toolText(message.result, name), name);
  };

  return {
    async listDesigns() {
      const value = await callTool("listDesigns", {});
      if (!Array.isArray(value)) {
        throw new Error("Sheet listDesigns returned an unexpected shape");
      }
      return value.filter(
        (item): item is SheetDesign =>
          isRecord(item) && typeof item.id === "string",
      );
    },

    async listComments(designId: string) {
      const value = await callTool("listComments", {
        designId,
        status: "open",
      });
      if (!Array.isArray(value)) {
        throw new Error("Sheet listComments returned an unexpected shape");
      }
      return value.filter(
        (item): item is SheetThread =>
          isRecord(item) && typeof item.id === "string",
      );
    },
  };
}
