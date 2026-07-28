#!/usr/bin/env node
/**
 * Threads MCP Server — Meta Threads API
 * Đăng & quản lý nội dung Threads: text, ảnh, video, carousel; xem bài & reply.
 * Đăng theo quy trình container: tạo container -> (chờ xử lý) -> publish.
 * Thiết kế "ai cũng dùng được": chỉ cần điền 2 biến môi trường, không sửa code.
 *
 * ENV bắt buộc (khi GỌI TOOL):
 *   THREADS_USER_ID       - ID tài khoản Threads (threads-user-id)
 *   THREADS_ACCESS_TOKEN  - Access Token Threads (quyen threads_content_publish)
 * ENV tuỳ chọn:
 *   THREADS_GRAPH_VERSION - mặc định v1.0
 *
 * LƯU Ý: server KHÔNG thoát khi thiếu env.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, Tool } from "@modelcontextprotocol/sdk/types.js";

const GRAPH = process.env.THREADS_GRAPH_VERSION || "v1.0";
const BASE = `https://graph.threads.net/${GRAPH}`;

function cfg() {
  const UID = process.env.THREADS_USER_ID || "";
  const TOKEN = process.env.THREADS_ACCESS_TOKEN || "";
  const missing: string[] = [];
  if (!UID) missing.push("THREADS_USER_ID");
  if (!TOKEN) missing.push("THREADS_ACCESS_TOKEN");
  return { UID, TOKEN, missing };
}

async function api(path: string, method: "GET" | "POST", params: Record<string, any> = {}): Promise<any> {
  const c = cfg();
  if (c.missing.length) throw new Error(`Thieu cau hinh: ${c.missing.join(", ")}. Dien cac bien moi truong trong cau hinh MCP.`);
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) body.set(k, String(v));
  body.set("access_token", c.TOKEN);
  let url = `${BASE}${path}`;
  const opt: any = { method };
  if (method === "GET") url += `?${body.toString()}`;
  else opt.body = body;
  const res = await fetch(url, opt);
  return res.json();
}

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

// Tạo container -> (chờ nếu media) -> publish
async function publish(c: ReturnType<typeof cfg>, params: Record<string, any>, needWait: boolean): Promise<any> {
  const created: any = await api(`/${c.UID}/threads`, "POST", params);
  if (!created.id) return created;
  const creation_id = created.id;
  if (needWait) {
    for (let i = 0; i < 20; i++) {
      const st: any = await api(`/${creation_id}`, "GET", { fields: "status" });
      if (st.status === "FINISHED") break;
      if (st.status === "ERROR") return { error: "Container xu ly loi", detail: st };
      await sleep(3000);
    }
  }
  const published: any = await api(`/${c.UID}/threads_publish`, "POST", { creation_id });
  return { container: creation_id, published };
}

const TOOLS: Tool[] = [
  { name: "get_profile", description: "Lay thong tin ho so Threads (username, ten, tieu su).", inputSchema: { type: "object", properties: {} } },
  { name: "post_text", description: "Dang bai text len Threads.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "post_image", description: "Dang bai kem 1 anh len Threads tu URL anh cong khai.", inputSchema: { type: "object", properties: { image_url: { type: "string" }, text: { type: "string", description: "Caption (tuy chon)" } }, required: ["image_url"] } },
  { name: "post_video", description: "Dang bai kem video len Threads tu URL video cong khai.", inputSchema: { type: "object", properties: { video_url: { type: "string" }, text: { type: "string" } }, required: ["video_url"] } },
  { name: "post_carousel", description: "Dang carousel (nhieu anh/video) len Threads.", inputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { image_url: { type: "string" }, video_url: { type: "string" } } } }, text: { type: "string" } }, required: ["items"] } },
  { name: "list_threads", description: "Lay danh sach bai da dang tren Threads.", inputSchema: { type: "object", properties: { limit: { type: "number", description: "mac dinh 10" } } } },
  { name: "get_thread", description: "Lay chi tiet mot bai theo thread_id.", inputSchema: { type: "object", properties: { thread_id: { type: "string" } }, required: ["thread_id"] } },
  { name: "get_replies", description: "Lay cac reply cua mot bai.", inputSchema: { type: "object", properties: { thread_id: { type: "string" } }, required: ["thread_id"] } },
  { name: "reply", description: "Tra loi (reply) vao mot bai Threads.", inputSchema: { type: "object", properties: { reply_to_id: { type: "string" }, text: { type: "string" } }, required: ["reply_to_id", "text"] } },
];

async function handle(name: string, a: any): Promise<any> {
  const c = cfg();
  switch (name) {
    case "get_profile": return api(`/${c.UID}`, "GET", { fields: "id,username,name,threads_biography" });
    case "post_text": return publish(c, { media_type: "TEXT", text: a.text }, false);
    case "post_image": return publish(c, { media_type: "IMAGE", image_url: a.image_url, text: a.text }, false);
    case "post_video": return publish(c, { media_type: "VIDEO", video_url: a.video_url, text: a.text }, true);
    case "post_carousel": {
      const childIds: string[] = [];
      for (const it of (a.items || [])) {
        const p: any = it.video_url
          ? { media_type: "VIDEO", video_url: it.video_url, is_carousel_item: true }
          : { media_type: "IMAGE", image_url: it.image_url, is_carousel_item: true };
        const child: any = await api(`/${c.UID}/threads`, "POST", p);
        if (!child.id) return { error: "Tao carousel item loi", detail: child };
        childIds.push(child.id);
      }
      return publish(c, { media_type: "CAROUSEL", children: childIds.join(","), text: a.text }, true);
    }
    case "list_threads": return api(`/${c.UID}/threads`, "GET", { limit: a.limit ?? 10, fields: "id,text,media_type,permalink,timestamp" });
    case "get_thread": return api(`/${a.thread_id}`, "GET", { fields: "id,text,media_type,permalink,timestamp,username" });
    case "get_replies": return api(`/${a.thread_id}/replies`, "GET", { fields: "id,text,username,timestamp" });
    case "reply": return publish(c, { media_type: "TEXT", text: a.text, reply_to_id: a.reply_to_id }, false);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "threads-mcp-server", version: "1.0.0" }, { capabilities: { tools: {} } });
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
async function main() { const t = new StdioServerTransport(); await server.connect(t); console.error("Threads MCP Server running on stdio"); }
main().catch((e) => { console.error("Fatal:", e); process.exit(1); });