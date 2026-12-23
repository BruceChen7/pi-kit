import { describe, expect, it } from "vitest";
import { createSheetClient, parseRpcResponse } from "./client.js";

type RequestBody = {
  id: number;
  method: string;
  params: { name: string; arguments: Record<string, unknown> };
};

type Handler = (
  name: string,
  args: Record<string, unknown>,
  body: RequestBody,
) => Response | Promise<Response>;

function rpc(body: RequestBody, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function toolReply(body: RequestBody, payload: unknown): Response {
  return rpc(body, {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: false,
  });
}

function fakeFetch(handler: Handler) {
  const requests: {
    url: string;
    headers: Record<string, string>;
    body: RequestBody;
  }[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as RequestBody;
    requests.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
      body,
    });
    return handler(body.params.name, body.params.arguments, body);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

describe("Sheet MCP client", () => {
  it("calls listDesigns as a sessionless read-only request", async () => {
    const { fetchImpl, requests } = fakeFetch((_name, _args, body) =>
      toolReply(body, [{ id: "design_1", name: "Collect" }]),
    );
    const client = createSheetClient({
      url: "http://127.0.0.1:4100/mcp",
      fetchImpl,
    });

    await expect(client.listDesigns()).resolves.toEqual([
      { id: "design_1", name: "Collect" },
    ]);
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.url).toBe("http://127.0.0.1:4100/mcp");
    expect(request?.body).toMatchObject({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "listDesigns", arguments: {} },
    });
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers.accept).toBe("application/json, text/event-stream");
    expect(request?.headers["Mcp-Session-Id"]).toBeUndefined();
  });

  it("requests unresolved comments for a design", async () => {
    const thread = {
      id: "comment_1",
      body: "fix it",
      status: { kind: "assigned", agent: "pi" },
    };
    const { fetchImpl, requests } = fakeFetch((_name, _args, body) =>
      toolReply(body, [thread]),
    );
    const client = createSheetClient({
      url: "http://127.0.0.1:4100/mcp",
      fetchImpl,
    });

    await expect(client.listComments("design_1")).resolves.toEqual([thread]);
    expect(requests[0]?.body.params).toEqual({
      name: "listComments",
      arguments: { designId: "design_1", status: "open" },
    });
  });

  it("parses event-stream responses and picks the message for this request", async () => {
    const { fetchImpl } = fakeFetch((_name, _args, body) => {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          content: [
            { type: "text", text: JSON.stringify([{ id: "design_1" }]) },
          ],
          isError: false,
        },
      });
      return new Response(
        `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nevent: message\ndata: ${payload}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    const client = createSheetClient({
      url: "http://127.0.0.1:4100/mcp",
      fetchImpl,
    });
    await expect(client.listDesigns()).resolves.toEqual([{ id: "design_1" }]);
  });

  it("surfaces tool errors and JSON-RPC errors", async () => {
    const toolError = fakeFetch((_name, _args, body) =>
      rpc(body, {
        content: [{ type: "text", text: "Design not found" }],
        isError: true,
      }),
    );
    const client = createSheetClient({
      url: "http://127.0.0.1:4100/mcp",
      fetchImpl: toolError.fetchImpl,
    });
    await expect(client.listDesigns()).rejects.toThrow("Design not found");

    const rpcError = fakeFetch(
      (_name, _args, body) =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32601, message: "Method not supported" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const client2 = createSheetClient({
      url: "http://127.0.0.1:4100/mcp",
      fetchImpl: rpcError.fetchImpl,
    });
    await expect(client2.listDesigns()).rejects.toThrow(
      "Sheet MCP listDesigns failed: Method not supported",
    );
  });

  it("reports HTTP failures with their detail", async () => {
    const { fetchImpl } = fakeFetch(
      () =>
        new Response(JSON.stringify({ error: "Server exploded" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = createSheetClient({
      url: "http://127.0.0.1:4100/mcp",
      fetchImpl,
    });
    await expect(client.listDesigns()).rejects.toThrow(
      "Sheet MCP listDesigns answered HTTP 500: Server exploded",
    );
  });

  it("wraps network failures with the MCP url", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const client = createSheetClient({
      url: "http://127.0.0.1:4999/mcp",
      fetchImpl,
    });
    await expect(client.listDesigns()).rejects.toThrow(
      "Sheet is not reachable at http://127.0.0.1:4999/mcp (fetch failed)",
    );
  });

  it("rejects unexpected payload shapes and non-JSON tool content", async () => {
    const wrongShape = fakeFetch((_name, _args, body) =>
      toolReply(body, { designs: [] }),
    );
    const client = createSheetClient({
      url: "http://127.0.0.1:4100/mcp",
      fetchImpl: wrongShape.fetchImpl,
    });
    await expect(client.listDesigns()).rejects.toThrow("unexpected shape");

    const nonJson = fakeFetch((_name, _args, body) =>
      rpc(body, {
        content: [{ type: "text", text: "plain text" }],
        isError: false,
      }),
    );
    const client2 = createSheetClient({
      url: "http://127.0.0.1:4100/mcp",
      fetchImpl: nonJson.fetchImpl,
    });
    await expect(client2.listComments("design_1")).rejects.toThrow(
      "non-JSON content",
    );
  });

  it("rejects responses for a different request id", () => {
    expect(() =>
      parseRpcResponse(
        JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} }),
        "application/json",
        1,
      ),
    ).toThrow("did not match the request id");
    expect(() => parseRpcResponse("", "application/json", 1)).toThrow(
      "empty response",
    );
  });
});
