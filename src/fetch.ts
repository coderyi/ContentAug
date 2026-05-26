import Database from "better-sqlite3";
import { join } from "path";
import { existsSync, mkdirSync } from "fs";
import { AUG_DIR } from "./profiles.js";

// ── SQLite 初始化 ─────────────────────────────────────────

function getDb(): Database.Database {
  if (!existsSync(AUG_DIR)) mkdirSync(AUG_DIR, { recursive: true });
  const db = new Database(join(AUG_DIR, "meta.sqlite"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS doc_cache (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      sha TEXT,
      cached_at INTEGER NOT NULL
    );
  `);
  return db;
}

const db = getDb();

// ── GitHub API fetch ──────────────────────────────────────

// raw=true：返回文件原始内容（用于 /contents/ 接口）
// raw=false：返回 JSON（用于 releases、trees 等接口）
function githubHeaders(token?: string, raw = false): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: raw ? "application/vnd.github.v3.raw" : "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

async function githubFetch(
  path: string,
  token?: string,
  raw = false
): Promise<Response> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: githubHeaders(token, raw),
  });
  if (!res.ok) {
    throw new Error(`GitHub API 请求失败：${res.status} ${res.statusText} — ${path}`);
  }
  return res;
}

// ── OpenAPI Spec ──────────────────────────────────────────

export async function fetchOpenApiSpec(
  repo: string,
  path: string,
  token?: string
): Promise<object> {
  const cacheId = `openapi:${repo}:${path}`;

  // 检查远端最新 release tag（需要 JSON 响应）
  console.log(`    正在检查 ${repo} 最新版本...`);
  const releaseRes = await fetch(
    `https://api.github.com/repos/${repo}/releases/latest`,
    { headers: githubHeaders(token, false) }
  );
  const remoteTag: string | undefined = releaseRes.ok
    ? ((await releaseRes.json()) as { tag_name: string }).tag_name
    : undefined;

  if (remoteTag) {
    const localMeta = db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(`tag:${cacheId}`) as { value: string } | undefined;

    if (localMeta?.value === remoteTag) {
      const cached = db
        .prepare("SELECT content FROM doc_cache WHERE id = ?")
        .get(cacheId) as { content: string } | undefined;
      if (cached) {
        console.log(`    ✓ 缓存命中（版本 ${remoteTag}），跳过下载`);
        return JSON.parse(cached.content);
      }
    }
  }

  // 先获取文件元数据（sha），再用 Git Blobs API 下载大文件
  console.log(`    正在获取文件元数据：${path}`);
  const metaRes = await githubFetch(`/repos/${repo}/contents/${path}`, token, false);
  const meta = (await metaRes.json()) as { sha: string; size: number };

  const sizeMB = meta.size ? ` (${(meta.size / 1024 / 1024).toFixed(1)} MB)` : "";
  console.log(`    正在下载 OpenAPI spec${sizeMB}，文件较大请耐心等待...`);
  const blobRes = await githubFetch(`/repos/${repo}/git/blobs/${meta.sha}`, token, true);
  const text = await blobRes.text();
  console.log(`    下载完成，正在解析 JSON...`);
  const spec = JSON.parse(text);

  db.prepare("INSERT OR REPLACE INTO doc_cache VALUES (?, ?, ?, ?)").run(
    cacheId,
    text,
    remoteTag ?? null,
    Date.now()
  );
  if (remoteTag) {
    db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(
      `tag:${cacheId}`,
      remoteTag
    );
  }

  return spec;
}

// ── GitHub 仓库文档（按路径列表）─────────────────────────

export interface RepoDoc {
  content: string;
  url: string;
  source: string;
  path: string;
}

async function fetchRepoTree(
  owner: string,
  repo: string,
  token?: string
): Promise<Array<{ path: string; type: string; sha: string }>> {
  const res = await githubFetch(
    `/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`,
    token,
    false  // JSON 响应
  );
  const data = (await res.json()) as {
    tree: Array<{ path: string; type: string; sha: string }>;
  };
  return data.tree;
}

export async function fetchRepoDocs(
  owner: string,
  repo: string,
  paths: string[],
  token?: string
): Promise<RepoDoc[]> {
  // 获取仓库文件树，匹配符合 paths 前缀的文件
  console.log(`    正在获取 ${owner}/${repo} 文件树...`);
  const tree = await fetchRepoTree(owner, repo, token);

  const matchedFiles = tree.filter((item) => {
    if (item.type !== "blob") return false;
    return paths.some((p) => {
      if (p.endsWith("/")) return item.path.startsWith(p);
      return item.path === p;
    });
  });

  const TEXT_EXTENSIONS = /\.(md|mdx|rst|txt|adoc|json|yaml|yml)$/i;
  const textFiles = matchedFiles.filter((f) => TEXT_EXTENSIONS.test(f.path));

  const total = textFiles.length;
  let done = 0;
  console.log(`    共匹配 ${total} 个文件，开始下载...`);

  // 限制并发数，避免触发 GitHub API 速率限制
  const CONCURRENCY = 5;
  let active = 0;
  const pending: Array<() => void> = [];
  const acquire = () => new Promise<void>((resolve) => {
    if (active < CONCURRENCY) { active++; resolve(); }
    else pending.push(() => { active++; resolve(); });
  });
  const release = () => { active--; pending.shift()?.(); };

  const results = await Promise.allSettled(
    textFiles.map(async (file): Promise<RepoDoc> => {
      const cacheId = `github-file:${owner}/${repo}:${file.sha}`;
      const cached = db
        .prepare("SELECT content FROM doc_cache WHERE id = ?")
        .get(cacheId) as { content: string } | undefined;

      if (cached) {
        done++;
        process.stdout.write(`\r    进度：${done}/${total}（缓存命中：${file.path}）`);
        return {
          content: cached.content,
          url: `https://github.com/${owner}/${repo}/blob/HEAD/${file.path}`,
          source: `${owner}/${repo}`,
          path: file.path,
        };
      }

      await acquire();
      try {
        const res = await githubFetch(
          `/repos/${owner}/${repo}/contents/${file.path}`,
          token,
          true  // 原始文件内容
        );
        const content = await res.text();

        db.prepare("INSERT OR REPLACE INTO doc_cache VALUES (?, ?, ?, ?)").run(
          cacheId,
          content,
          file.sha,
          Date.now()
        );

        done++;
        process.stdout.write(`\r    进度：${done}/${total}（已下载：${file.path}）`);

        return {
          content,
          url: `https://github.com/${owner}/${repo}/blob/HEAD/${file.path}`,
          source: `${owner}/${repo}`,
          path: file.path,
        };
      } finally {
        release();
      }
    })
  );
  process.stdout.write("\n");

  return results
    .filter(
      (r): r is PromiseFulfilledResult<RepoDoc> => r.status === "fulfilled"
    )
    .map((r) => r.value);
}

// ── 任意 URL（GitHub 单文件 或 普通网页）─────────────────

export async function fetchUrlContent(
  url: string,
  token?: string
): Promise<{ content: string; title: string }> {
  // GitHub 单文件：/blob/ 链接 → Contents API
  const GITHUB_BLOB = /github\.com\/([^/]+)\/([^/]+)\/blob\/[^/]+\/(.+)/;
  const match = url.match(GITHUB_BLOB);

  if (match) {
    const [, owner, repo, path] = match;
    const res = await githubFetch(`/repos/${owner}/${repo}/contents/${path}`, token, true);
    const content = await res.text();
    return { content, title: `${owner}/${repo}/${path}` };
  }

  // 普通网页：fetch HTML + Readability 提取正文
  const { JSDOM } = await import("jsdom");
  const { Readability } = await import("@mozilla/readability");

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`获取网页失败：${res.status} ${res.statusText} — ${url}`);
  }
  const html = await res.text();
  const dom = new JSDOM(html, { url });
  const article = new Readability(dom.window.document).parse();

  return {
    content: article?.textContent ?? html,
    title: article?.title ?? url,
  };
}
