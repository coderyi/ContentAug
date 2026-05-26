import { getProfile, saveProfiles, loadProfiles, EMPTY_PROFILES, DEFAULT_PROFILE, PROFILES_PATH, parseGitRepoUrl } from "./profiles.js";
import { existsSync } from "fs";
import {
  fetchOpenApiSpec,
  fetchRepoDocs,
  fetchUrlContent,
} from "./fetch.js";
import {
  addDocumentsToIndex,
  openApiToDocuments,
  repoDocsToDocuments,
  clearOramaDb,
} from "./index.js";
import { Document } from "@langchain/core/documents";

// 若 profiles.json 不存在则生成；已有则确保 default profile 存在
export function ensureProfilesFile(): void {
  if (!existsSync(PROFILES_PATH)) {
    saveProfiles(EMPTY_PROFILES);
    console.log(`已生成 profiles.json：${PROFILES_PATH}`);
    console.log(`默认 Profile [default] 已就绪，可使用 contentaug add / add-repo 添加来源。`);
    return;
  }
  // 兼容已有用户：若 profiles.json 中缺少 default profile 则补上
  const file = loadProfiles();
  if (!file.profiles.some((p) => p.id === "default")) {
    file.profiles.unshift(DEFAULT_PROFILE);
    saveProfiles(file);
    console.log(`已自动补充 [default] Profile 到 profiles.json`);
  }
}


export async function initProfile(profileId: string): Promise<void> {
  ensureProfilesFile();
  const profileInfo = getProfile(profileId);
  const token = process.env.GITHUB_TOKEN;

  // 重建索引前清除旧数据
  clearOramaDb(profileId);

  let totalIndexed = 0;

  for (const source of profileInfo.sources) {
    const label = source.type === "git-repo" && source.parser ? `${source.type}:${source.parser}` : source.type;
    console.log(`\n  → [${source.id}]（${label}）`);

    try {
      let docs: Document[] = [];

      if (source.type === "git-repo") {
        const { host, owner, repo } = parseGitRepoUrl(source.url);
        if (host !== "github.com") throw new Error(`暂仅支持 GitHub 仓库，${host} 支持即将推出`);
        if (source.parser === "openapi") {
          const spec = await fetchOpenApiSpec(`${owner}/${repo}`, source.paths[0], token);
          docs = openApiToDocuments(spec as Record<string, unknown>, profileId);
          console.log(`    ✓ OpenAPI：${docs.length} 个 endpoint`);
        } else {
          const repoDocs = await fetchRepoDocs(owner, repo, source.paths, token);
          docs = repoDocsToDocuments(repoDocs, profileId);
          console.log(`    ✓ ${owner}/${repo}：${repoDocs.length} 个文件`);
        }
      } else if (source.type === "url") {
        const { content, title } = await fetchUrlContent(source.url, token);
        docs = [new Document({
          pageContent: content,
          metadata: { profile: profileId, source_type: "url", source_id: source.id, url: source.url, title },
        })];
        console.log(`    ✓ ${title}`);
      }

      if (docs.length > 0) {
        console.log(`    正在向量化并写入索引...`);
        await addDocumentsToIndex(profileId, docs);
        totalIndexed += docs.length;
        console.log(`    ✓ 已索引，累计 ${totalIndexed} 个文档，现在可搜索`);
      }
    } catch (err) {
      console.error(`    ✗ 来源 [${source.id}] 处理失败：${(err as Error).message}`);
    }
  }

  if (totalIndexed === 0) {
    console.log(`\n  ⚠ 没有成功获取任何文档，知识库为空`);
  }
}


export async function initAllProfiles(): Promise<void> {
  ensureProfilesFile();
  const { profiles } = loadProfiles();
  for (const profile of profiles) {
    console.log(`\n初始化 profile [${profile.id}]：${profile.name}`);
    await initProfile(profile.id);
    console.log(`profile [${profile.id}] 完成。`);
  }
}

