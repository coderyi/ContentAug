import { Command } from "commander";
import { Document } from "@langchain/core/documents";
import {
  getProfile,
  getActiveProfile,
  setActiveProfile,
  loadProfiles,
  addSourceToProfile,
  parseGitRepoUrl,
} from "./profiles.js";
import { addDocumentsToIndex, getChunkCount } from "./index.js";
import { fetchUrlContent, fetchRepoDocs } from "./fetch.js";
import { initProfile, initAllProfiles, ensureProfilesFile } from "./initializer.js";
import { invalidateEngine } from "./search.js";

const program = new Command()
  .name("contentaug")
  .description("ContentAug")
  .version("0.1.0");

// ── init ──────────────────────────────────────────────────

program
  .command("init [profileId]")
  .description("初始化指定 Profile 的本地索引（默认使用活跃 Profile）")
  .option("--all", "初始化 profiles.json 中所有 Profile")
  .action(async (profileId?: string, opts?: { all?: boolean }) => {
    try {
      if (opts?.all) {
        await initAllProfiles();
        console.log("\n所有 Profile 初始化完成。");
      } else {
        ensureProfilesFile();
        const id = profileId ?? getActiveProfile();
        console.log(`初始化 Profile [${id}]...`);
        await initProfile(id);
        console.log(`Profile [${id}] 初始化完成。`);
      }
    } catch (err) {
      console.error(`✗ 初始化失败：${(err as Error).message}`);
      process.exit(1);
    }
  });

// ── use ───────────────────────────────────────────────────

program
  .command("use <profileId>")
  .description("切换当前活跃 Profile")
  .action((profileId: string) => {
    setActiveProfile(profileId);
    const profileInfo = getProfile(profileId);
    console.log(`已切换到 Profile：${profileInfo.name} (${profileId})`);
  });

// ── profiles ────────────────────────────────────────────────

program
  .command("profiles")
  .description("列出所有可用 Profile")
  .action(() => {
    ensureProfilesFile();
    const { profiles } = loadProfiles();
    const active = getActiveProfile();
    console.log("");
    profiles.forEach((t) => {
      const marker = t.id === active ? " ← 当前" : "";
      console.log(`  ${t.id}${marker}`);
      console.log(`    ${t.name}: ${t.description}`);
      console.log(`    来源数量：${t.sources.length}`);
      console.log("");
    });
  });

// ── status ────────────────────────────────────────────────

program
  .command("status [profileId]")
  .description("显示指定 Profile 的本地索引状态（默认使用活跃 Profile）")
  .action(async (profileId?: string) => {
    ensureProfilesFile();
    const id = profileId ?? getActiveProfile();
    const profileInfo = getProfile(id);
    const count = getChunkCount(id);
    console.log(`Profile：${profileInfo.name} (${id})`);
    console.log(`向量索引文档块数：${count}`);
    console.log(`来源数量：${profileInfo.sources.length}`);
    profileInfo.sources.forEach((s) => {
      const lock = s.locked ? " [内置]" : "";
      const label = s.type === "git-repo" && s.parser ? `${s.type}:${s.parser}` : s.type;
      console.log(`  - ${label}: ${s.url}${lock}`);
    });
  });

// ── validate ──────────────────────────────────────────────

program
  .command("validate")
  .description("校验 profiles.json 格式是否合法")
  .action(() => {
    try {
      loadProfiles();
      console.log("✓ profiles.json 格式正确。");
    } catch (err) {
      console.error("✗ profiles.json 格式错误：", (err as Error).message);
      process.exit(1);
    }
  });

// ── add ───────────────────────────────────────────────────

program
  .command("add <url>")
  .description("将一个链接加入知识库")
  .option("--profile <profileId>", "目标 Profile ID（默认使用活跃 Profile）")
  .action(async (url: string, opts: { profile?: string }) => {
    try {
      ensureProfilesFile();
      const profileId = opts.profile ?? getActiveProfile();
      getProfile(profileId);
      const token = process.env.GITHUB_TOKEN;
      console.log(`正在获取内容：${url}`);
      const { content, title } = await fetchUrlContent(url, token);
      await addDocumentsToIndex(profileId, [
        new Document({
          pageContent: content,
          metadata: { profile: profileId, source_type: "user_added", url, title },
        }),
      ]);
      addSourceToProfile(profileId, {
        id: `user-${Date.now()}`,
        type: "url",
        url,
        description: title,
        locked: false,
        addedAt: new Date().toISOString(),
      });
      invalidateEngine(profileId);
      console.log(`✓ 已加入 Profile [${profileId}] 知识库：${title}`);
    } catch (err) {
      console.error(`✗ 添加失败：${(err as Error).message}`);
      process.exit(1);
    }
  });

// ── add-repo ──────────────────────────────────────────────

program
  .command("add-repo <repo>")
  .description("将 Git 仓库的文档加入知识库（支持 owner/repo 或完整 URL）")
  .option("--profile <profileId>", "目标 Profile ID（默认使用活跃 Profile）")
  .option(
    "--paths <paths>",
    "指定拉取路径，逗号分隔，默认 README.md,docs/",
    "README.md,docs/"
  )
  .action(
    async (repoInput: string, opts: { profile?: string; paths: string }) => {
      try {
        ensureProfilesFile();
        const profileId = opts.profile ?? getActiveProfile();
        getProfile(profileId);
        const { host, owner, repo } = parseGitRepoUrl(repoInput);
        if (host !== "github.com") throw new Error(`暂仅支持 GitHub 仓库，${host} 支持即将推出`);
        const paths = opts.paths.split(",").map((p) => p.trim());
        const token = process.env.GITHUB_TOKEN;

        console.log(`正在拉取 ${owner}/${repo} 文档...`);
        const repoDocs = await fetchRepoDocs(owner, repo, paths, token);

        await addDocumentsToIndex(
          profileId,
          repoDocs.map(
            (d) =>
              new Document({
                pageContent: d.content,
                metadata: {
                  profile: profileId,
                  source_type: "git-repo",
                  source: d.source,
                  path: d.path,
                  url: d.url,
                },
              })
          )
        );

        addSourceToProfile(profileId, {
          id: `${owner}-${repo}`,
          type: "git-repo",
          url: repoInput,
          paths,
          description: "",
          locked: false,
          addedAt: new Date().toISOString(),
        });
        invalidateEngine(profileId);

        console.log(
          `✓ 已加入 ${repoDocs.length} 个文件至 Profile [${profileId}]。`
        );
      } catch (err) {
        console.error(`✗ 添加仓库失败：${(err as Error).message}`);
        process.exit(1);
      }
    }
  );

// ── serve（供 npx contentaug serve 调用）────────────────────

program
  .command("serve")
  .description("启动 MCP Server（stdio 模式）")
  .action(async () => {
    // 动态 import 避免 MCP SDK 在 CLI 帮助时初始化
    await import("./server.js");
  });

program.parse();
