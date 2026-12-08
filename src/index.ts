#!/usr/bin/env node
/**
 * Threads MCP Server — Meta Threads API
 * Đăng & quản lý nội dung Threads: text, ảnh, video, carousel; xem bài & reply.
 * Đăng theo quy trình container: tạo container -> (chờ xử lý) -> publish.
 * Thiết kế "ai cũng dùng được": chỉ cần điền 2 biến môi trường, không sửa code.
 *
 * Moi tool cung nhan 2 tham so tuy chon threads_user_id/access_token de dung nhieu tai
 * khoan tren cung 1 server (multi-tenant qua Evose Parameter Configuration). Neu khong
 * truyen, server dung THREADS_USER_ID/THREADS_ACCESS_TOKEN mac dinh.
 *
 * ENV bắt buộc (khi khong truyen threads_user_id/access_token luc goi tool):
 *   THREADS_USER_ID       - ID tài khoản Threads (threads-user-id)
 *   THREADS_ACCESS_TOKEN  - Access Token Threads (quyen threads_content_publish)
 * ENV tuỳ chọn:
 *   THREADS_GRAPH_VERSION - mặc định v1.0
 *   MCP_TRANSPORT         - "stdio" (mặc định, dùng cho npx) hoặc "http" (remote, dùng cho Evose)
 * ENV bắt buộc khi MCP_TRANSPORT=http:
 *   MCP_AUTH_TOKEN        - secret dùng để xác thực header Authorization: Bearer <token>
 * ENV tuỳ chọn khi MCP_TRANSPORT=http:
 *   HOST                  - địa chỉ bind, mặc định 127.0.0.1 (đứng sau reverse proxy)
 *   PORT                  - cổng lắng nghe, mặc định 8790
 *   MCP_PUBLIC_HOST       - hostname công khai (qua Caddy/Nginx) để chặn DNS rebinding
 *
 * LƯU Ý: server KHÔNG thoát khi thiếu env.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { CallToolRequestSchema, ListToolsRequestSchema, Tool } from "@modelcontextprotocol/sdk/types.js";

const GRAPH = process.env.THREADS_GRAPH_VERSION || "v1.0";
const BASE = `https://graph.threads.net/${GRAPH}`;

// ID cua Meta chi gom chu so, chu cai va dau gach duoi, vi du 123_456. Khong kiem
// thi mot id nhu "me/accounts?fields=access_token&x=" doi han endpoint Graph API, va
// "me/permissions" voi method DELETE thu hoi quyen cua token mac dinh tren server.
const ID_RE = /^[0-9A-Za-z_]{1,64}$/;
function safeId(v: any, label: string): string {
  const raw = typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
  if (!ID_RE.test(raw)) throw new Error(`${label} khong hop le: chi nhan chu so, chu cai va dau gach duoi, toi da 64 ky tu.`);
  return raw;
}

function cfg(a: any = {}) {
  const argId = typeof a.threads_user_id === "string" || typeof a.threads_user_id === "number" ? String(a.threads_user_id).trim() : "";
  const argToken = typeof a.access_token === "string" ? a.access_token.trim() : "";
  const missing: string[] = [];
  // Truyen mot nua thi phai truyen du ca cap, KHONG roi ve credential mac dinh cua
  // server. Mot o access_token de trong tung lam bai cua tai khoan nay dang len tai
  // khoan khac ma van bao thanh cong.
  if (argId || argToken) {
    if (!argId) missing.push("threads_user_id (da truyen access_token nen phai truyen du ca cap)");
    if (!argToken) missing.push("access_token (da truyen threads_user_id nen phai truyen du ca cap)");
    if (argId) safeId(argId, "threads_user_id");
    return { UID: argId, TOKEN: argToken, missing };
  }
  const UID = process.env.THREADS_USER_ID || "";
  const TOKEN = process.env.THREADS_ACCESS_TOKEN || "";
  if (!UID) missing.push("threads_user_id (hoac bien moi truong THREADS_USER_ID)");
  if (!TOKEN) missing.push("access_token (hoac bien moi truong THREADS_ACCESS_TOKEN)");
  if (UID) safeId(UID, "THREADS_USER_ID");
  return { UID, TOKEN, missing };
}

const CRED_PROPS = {
  threads_user_id: { type: "string", description: "ID tai khoan Threads. Bo qua neu server da co san THREADS_USER_ID mac dinh." },
  access_token: { type: "string", description: "Threads Access Token. Bo qua neu server da co san THREADS_ACCESS_TOKEN mac dinh." },
};

async function api(path: string, method: "GET" | "POST", params: Record<string, any> = {}, a: any = {}): Promise<any> {
  const c = cfg(a);
  if (c.missing.length) throw new Error(`Thieu cau hinh: ${c.missing.join(", ")}. Truyen threads_user_id/access_token khi goi tool, hoac dien bien moi truong tren server.`);
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) body.set(k, String(v));
  body.set("access_token", c.TOKEN);
  let url = `${BASE}${path}`;
  const opt: any = { method };
  if (method === "GET") url += `?${body.toString()}`;
  else opt.body = body;
  const res = await fetch(url, opt);
  return redactToken(await res.json(), c.TOKEN);
}

// Graph API paging links ("paging.next") repeat the access token in their query string. They are
// dropped from every answer so the token never reaches the model's context or a log.
function redactToken(value: any, token: string): any {
  if (Array.isArray(value)) return value.map((item) => redactToken(item, token));
  if (value && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if ((k === "next" || k === "previous") && typeof v === "string" && v.includes("access_token=")) continue;
      out[k] = redactToken(v, token);
    }
    return out;
  }
  if (typeof value === "string" && token && value.includes(token)) return value.split(token).join("[redacted]");
  return value;
}

// Insights (permission threads_manage_insights). Post metrics are lifetime totals.
const POST_METRICS = ["views", "likes", "replies", "reposts", "quotes", "shares"];
const ACCOUNT_METRICS = ["views", "likes", "replies", "reposts", "quotes", "clicks", "followers_count"];

function pickMetrics(requested: any, allowed: string[]): string {
  const list = Array.isArray(requested) ? requested.filter((m) => typeof m === "string" && allowed.includes(m)) : [];
  return (list.length ? list : allowed).join(",");
}

// { data: [{ name, values: [{ value }] | total_value: { value } }] } -> { views: 12, likes: 3 }
function flattenInsights(res: any): Record<string, any> {
  if (!res || !Array.isArray(res.data)) return { error: res?.error?.message || "No insights returned", detail: res?.error };
  const out: Record<string, any> = {};
  for (const m of res.data) {
    if (!m || typeof m.name !== "string") continue;
    if (m.total_value && typeof m.total_value.value === "number") out[m.name] = m.total_value.value;
    else if (Array.isArray(m.link_total_values)) out[m.name] = m.link_total_values.map((l: any) => ({ url: l.link_url, clicks: l.value }));
    else if (Array.isArray(m.values)) out[m.name] = m.values.reduce((sum: number, v: any) => sum + (typeof v?.value === "number" ? v.value : 0), 0);
  }
  return out;
}

// A date ("2026-11-01") or unix seconds -> unix seconds, as the insights endpoint wants it.
function toUnixSeconds(v: any, label: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" || /^\d+$/.test(String(v)) ? Number(v) : Math.floor(Date.parse(String(v)) / 1000);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} khong hop le: dung ngay YYYY-MM-DD hoac unix seconds.`);
  return n;
}

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

// Tạo container -> (chờ nếu media) -> publish
async function publish(c: ReturnType<typeof cfg>, params: Record<string, any>, needWait: boolean, a: any = {}): Promise<any> {
  const created: any = await api(`/${c.UID}/threads`, "POST", params, a);
  if (!created.id) return created;
  const creation_id = created.id;
  if (needWait) {
    for (let i = 0; i < 20; i++) {
      const st: any = await api(`/${creation_id}`, "GET", { fields: "status" }, a);
      if (st.status === "FINISHED") break;
      if (st.status === "ERROR") return { error: "Container xu ly loi", detail: st };
      await sleep(3000);
    }
  }
  const published: any = await api(`/${c.UID}/threads_publish`, "POST", { creation_id }, a);
  return { container: creation_id, published };
}

const TOOLS: Tool[] = [
  { name: "get_profile", description: "Lay thong tin ho so Threads (username, ten, tieu su).", inputSchema: { type: "object", properties: { ...CRED_PROPS } } },
  { name: "post_text", description: "Dang bai text len Threads.", inputSchema: { type: "object", properties: { text: { type: "string" }, ...CRED_PROPS }, required: ["text"] } },
  { name: "post_image", description: "Dang bai kem 1 anh len Threads tu URL anh cong khai.", inputSchema: { type: "object", properties: { image_url: { type: "string" }, text: { type: "string", description: "Caption (tuy chon)" }, ...CRED_PROPS }, required: ["image_url"] } },
  { name: "post_video", description: "Dang bai kem video len Threads tu URL video cong khai.", inputSchema: { type: "object", properties: { video_url: { type: "string" }, text: { type: "string" }, ...CRED_PROPS }, required: ["video_url"] } },
  { name: "post_carousel", description: "Dang carousel (nhieu anh/video) len Threads.", inputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { image_url: { type: "string" }, video_url: { type: "string" } } } }, text: { type: "string" }, ...CRED_PROPS }, required: ["items"] } },
  { name: "list_threads", description: "Lay danh sach bai da dang tren Threads.", inputSchema: { type: "object", properties: { limit: { type: "number", description: "mac dinh 10" }, ...CRED_PROPS } } },
  { name: "get_thread", description: "Lay chi tiet mot bai theo thread_id.", inputSchema: { type: "object", properties: { thread_id: { type: "string" }, ...CRED_PROPS }, required: ["thread_id"] } },
  { name: "get_replies", description: "Lay cac reply cua mot bai.", inputSchema: { type: "object", properties: { thread_id: { type: "string" }, ...CRED_PROPS }, required: ["thread_id"] } },
  { name: "get_thread_insights", description: "Lay so lieu cua mot bai: views, likes, replies, reposts, quotes, shares (can quyen threads_manage_insights).", inputSchema: { type: "object", properties: { thread_id: { type: "string" }, ...CRED_PROPS }, required: ["thread_id"] } },
  { name: "list_threads_with_insights", description: "Lay danh sach bai da dang kem so lieu tung bai (views, likes, replies, reposts, quotes, shares). Toi da 50 bai moi lan goi.", inputSchema: { type: "object", properties: { limit: { type: "number", description: "mac dinh 25, toi da 50" }, since: { type: "string", description: "YYYY-MM-DD hoac unix seconds (tuy chon)" }, until: { type: "string", description: "YYYY-MM-DD hoac unix seconds (tuy chon)" }, ...CRED_PROPS } } },
  { name: "get_account_insights", description: "Lay so lieu tai khoan trong mot khoang thoi gian: views, likes, replies, reposts, quotes, clicks (click vao link), followers_count.", inputSchema: { type: "object", properties: { since: { type: "string", description: "YYYY-MM-DD hoac unix seconds (tuy chon)" }, until: { type: "string", description: "YYYY-MM-DD hoac unix seconds (tuy chon)" }, metrics: { type: "array", items: { type: "string" }, description: "mac dinh: tat ca" }, ...CRED_PROPS } } },
  { name: "reply", description: "Tra loi (reply) vao mot bai Threads.", inputSchema: { type: "object", properties: { reply_to_id: { type: "string" }, text: { type: "string" }, ...CRED_PROPS }, required: ["reply_to_id", "text"] } },
];

async function handle(name: string, a: any): Promise<any> {
  const c = cfg(a);
  switch (name) {
    case "get_profile": return api(`/${c.UID}`, "GET", { fields: "id,username,name,threads_biography" }, a);
    case "post_text": return publish(c, { media_type: "TEXT", text: a.text }, false, a);
    case "post_image": return publish(c, { media_type: "IMAGE", image_url: a.image_url, text: a.text }, false, a);
    case "post_video": return publish(c, { media_type: "VIDEO", video_url: a.video_url, text: a.text }, true, a);
    case "post_carousel": {
      const childIds: string[] = [];
      for (const it of (a.items || [])) {
        const p: any = it.video_url
          ? { media_type: "VIDEO", video_url: it.video_url, is_carousel_item: true }
          : { media_type: "IMAGE", image_url: it.image_url, is_carousel_item: true };
        const child: any = await api(`/${c.UID}/threads`, "POST", p, a);
        if (!child.id) return { error: "Tao carousel item loi", detail: child };
        childIds.push(child.id);
      }
      return publish(c, { media_type: "CAROUSEL", children: childIds.join(","), text: a.text }, true, a);
    }
    case "list_threads": return api(`/${c.UID}/threads`, "GET", { limit: a.limit ?? 10, fields: "id,text,media_type,permalink,timestamp" }, a);
    case "get_thread": return api(`/${safeId(a.thread_id, "thread_id")}`, "GET", { fields: "id,text,media_type,permalink,timestamp,username" }, a);
    case "get_replies": return api(`/${safeId(a.thread_id, "thread_id")}/replies`, "GET", { fields: "id,text,username,timestamp" }, a);
    case "get_thread_insights":
      return flattenInsights(await api(`/${safeId(a.thread_id, "thread_id")}/insights`, "GET", { metric: POST_METRICS.join(",") }, a));
    case "list_threads_with_insights": {
      const limit = Math.min(Math.max(Number(a.limit) || 25, 1), 50);
      const list: any = await api(`/${c.UID}/threads`, "GET", {
        limit,
        fields: "id,text,media_type,permalink,timestamp",
        since: toUnixSeconds(a.since, "since"),
        until: toUnixSeconds(a.until, "until"),
      }, a);
      if (!Array.isArray(list?.data)) return list;
      const rows: any[] = [];
      // Five at a time: enough to be quick, few enough to stay under the API's rate limit.
      for (let i = 0; i < list.data.length; i += 5) {
        const chunk = list.data.slice(i, i + 5);
        const insights = await Promise.all(chunk.map((post: any) =>
          api(`/${safeId(post.id, "thread_id")}/insights`, "GET", { metric: POST_METRICS.join(",") }, a).then(flattenInsights).catch((e: any) => ({ error: e.message }))));
        chunk.forEach((post: any, index: number) => rows.push({ ...post, insights: insights[index] }));
      }
      return { data: rows, count: rows.length };
    }
    case "get_account_insights":
      return flattenInsights(await api(`/${c.UID}/threads_insights`, "GET", {
        metric: pickMetrics(a.metrics, ACCOUNT_METRICS),
        since: toUnixSeconds(a.since, "since"),
        until: toUnixSeconds(a.until, "until"),
      }, a));
    case "reply": return publish(c, { media_type: "TEXT", text: a.text, reply_to_id: a.reply_to_id }, false, a);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// Moi request HTTP phai co Server rieng. Mot instance dung chung se nem
// "Already connected to a transport" cho moi request den trong luc request truoc
// con mo, va cac tool cho Meta xu ly video giu response toi 60 giay.
function buildServer(): Server {
  const server = new Server({ name: "threads-mcp-server", version: "1.2.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      const { name, arguments: args } = req.params;
      const result = await handle(name, args ?? {});
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
    }
  });
  return server;
}
async function runHttp(): Promise<void> {
  const authToken = process.env.MCP_AUTH_TOKEN || "";
  if (!authToken) {
    console.error("Fatal: thieu MCP_AUTH_TOKEN (bat buoc khi MCP_TRANSPORT=http).");
    process.exit(1);
  }
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT) || 8790;
  const publicHost = process.env.MCP_PUBLIC_HOST;
  const app = createMcpExpressApp(publicHost ? { host, allowedHosts: [publicHost] } : { host });
  const jsonRpcError = (code: number, message: string) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

  app.post("/mcp", async (req, res) => {
    if (req.header("authorization") !== `Bearer ${authToken}`) {
      res.status(401).json(jsonRpcError(-32001, "Unauthorized"));
      return;
    }
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // Dang ky truoc khi connect: neu res dong som thi transport van duoc don,
    // khong de lai transport treo.
    res.on("close", () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e: any) {
      console.error("Error handling MCP request:", e);
      void transport.close();
      void server.close();
      if (!res.headersSent) res.status(500).json(jsonRpcError(-32603, "Internal server error"));
    }
  });
  app.get("/mcp", (_req, res) => res.status(405).json(jsonRpcError(-32000, "Method not allowed.")));
  app.delete("/mcp", (_req, res) => res.status(405).json(jsonRpcError(-32000, "Method not allowed.")));

  app.listen(port, host, () => console.error(`Threads MCP Server (HTTP) dang chay tren http://${host}:${port}/mcp`));
}

async function main(): Promise<void> {
  const transport = (process.env.MCP_TRANSPORT || "stdio").toLowerCase();
  if (transport === "http") {
    await runHttp();
  } else {
    const server = buildServer();
    const t = new StdioServerTransport();
    await server.connect(t);
    console.error("Threads MCP Server running on stdio");
  }
}
main().catch((e) => { console.error("Fatal:", e); process.exit(1); });