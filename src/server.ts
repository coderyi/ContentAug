import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Document } from "@langchain/core/documents";
import {
  getActiveProfile,
  setActiveProfile,
  getProfile,
  loadProfiles,
  addSourceToProfile,
} from "./profiles.js";
import { addDocumentsToIndex, getChunkCount } from "./index.js";
import { getEngine, invalidateEngine } from "./search.js";
import { fetchUrlContent } from "./fetch.js";
import { ensureProfilesFile } from "./initializer.js";

ensureProfilesFile();

function textResponse(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

const server = new Server(
  { name: "contentaug", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

// ── Tool 定义 ─────────────────────────────────────────────

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "search_docs",
      description:
        "Search the local RAG knowledge base for documentation. Use this when the user asks about APIs, frameworks, or libraries. Required: pass the user's exact question as the 'query' parameter. Example: search_docs({query: \"how to create a pull request\"}).",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Required. The user's question or search query. Must be a non-empty string." },
          profile: {
            type: "string",
            description: "Profile ID to search in (e.g. 'github', 'ios'). Defaults to active profile.",
          },
          topN: {
            type: "number",
            description: "Number of results to return (default: 5).",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "switch_profile",
      description: "Switch the active RAG profile",
      inputSchema: {
        type: "object",
        properties: {
          profile: { type: "string", description: "Profile ID to switch to" },
        },
        required: ["profile"],
      },
    },
    {
      name: "list_profiles",
      description: "List all available RAG profiles and their descriptions",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "add_document",
      description:
        "Add a URL's content to the knowledge base. Supports GitHub file links and regular web pages.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to fetch and index" },
          profile: {
            type: "string",
            description: "Target profile ID. Defaults to active profile.",
          },
        },
        required: ["url"],
      },
    },
  ],
}));

// ── Tool 处理 ─────────────────────────────────────────────

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  if (name === "search_docs") {
    const parsed = z
      .object({ query: z.string(), profile: z.string().optional(), topN: z.number().int().positive().optional() })
      .safeParse(args);
    if (!parsed.success) {
      return textResponse("Missing required parameter: 'query' (string). Please retry with: search_docs({query: \"your query here\"})");
    }
    const { query, profile, topN } = parsed.data;

    const profileId = profile ?? getActiveProfile();
    let profileInfo: ReturnType<typeof getProfile>;
    try {
      profileInfo = getProfile(profileId);
    } catch {
      return textResponse(`未找到 Profile \`${profileId}\`，请先用 \`list_profiles\` 查看可用 Profile。`);
    }
    const engine = await getEngine(profileId);
    const docs = await engine.retrieve(query, topN);

    if (docs.length === 0) {
      const chunkCount = getChunkCount(profileId);
      const text = chunkCount === 0
        ? `Profile **${profileInfo.name}** 尚未建立索引，请先运行 \`contentaug init ${profileId}\`。`
        : `Profile **${profileInfo.name}** 的知识库（共 ${chunkCount} 个片段）中未找到与「${query}」相关的内容，请换一种问法或使用英文关键词重试。`;
      return textResponse(text);
    }

    const chunksText = [
      `> Profile：**${profileInfo.name}**`,
      "",
      ...docs.map((doc, i) => {
        const url = doc.metadata["url"] as string | undefined;
        const label = doc.metadata["path"] ?? url ?? "未知来源";
        return [
          `### 片段 ${i + 1}`,
          url ? `来源：[${label}](${url})` : `来源：${label}`,
          "",
          doc.pageContent,
        ].join("\n");
      }),
    ].join("\n\n");

    return textResponse(chunksText);
  }

  if (name === "switch_profile") {
    const parsed2 = z.object({ profile: z.string() }).safeParse(args);
    if (!parsed2.success) {
      return textResponse("缺少参数 'profile'（string）。");
    }
    const { profile } = parsed2.data;
    let profileInfo: ReturnType<typeof getProfile>;
    try {
      profileInfo = getProfile(profile);
    } catch {
      return textResponse(`未找到 Profile \`${profile}\`，请先用 \`list_profiles\` 查看可用 Profile。`);
    }
    setActiveProfile(profile);
    return textResponse(`已切换到 profile：**${profileInfo.name}** (\`${profile}\`)`);
  }

  if (name === "list_profiles") {
    const { profiles } = loadProfiles();
    const active = getActiveProfile();
    const list = profiles
      .map(
        (p) =>
          `- \`${p.id}\`${p.id === active ? " ✓ 当前" : ""}：**${p.name}** — ${p.description}`
      )
      .join("\n");
    return textResponse(`## 可用 Profiles\n\n${list}`);
  }

  if (name === "add_document") {
    const parsed3 = z
      .object({ url: z.string().url(), profile: z.string().optional() })
      .safeParse(args);
    if (!parsed3.success) {
      return textResponse(`参数无效：${parsed3.error.issues[0]?.message ?? "url 必须是合法 URL"}`);
    }
    const { url, profile } = parsed3.data;

    const profileId = profile ?? getActiveProfile();
    getProfile(profileId);
    const token = process.env.GITHUB_TOKEN;
    let content: string, title: string;
    try {
      ({ content, title } = await fetchUrlContent(url, token));
    } catch (err) {
      return textResponse(`获取 URL 失败：${(err as Error).message}`);
    }

    const doc = new Document({
      pageContent: content,
      metadata: {
        profile: profileId,
        source_type: "user_added",
        url,
        title,
      },
    });

    await addDocumentsToIndex(profileId, [doc]);
    invalidateEngine(profileId);

    addSourceToProfile(profileId, {
      id: `user-${Date.now()}`,
      type: "url",
      url,
      description: title,
      locked: false,
      addedAt: new Date().toISOString(),
    });

    return textResponse(`已将「${title}」加入 Profile **${profileId}** 的知识库。`);
  }

  throw new Error(`Unknown tool: ${name}`);
});

// ── 启动 ──────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch(console.error);
