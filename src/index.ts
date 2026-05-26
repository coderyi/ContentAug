import { Document } from "@langchain/core/documents";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { create, insertMultiple, type AnyOrama } from "@orama/orama";
import { persistToFile, restoreFromFile } from "@orama/plugin-data-persistence/server";
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "fs";
import { join, resolve, sep } from "path";
import { AUG_DIR, ProfileIdSchema } from "./profiles.js";

// ── 文件路径 ──────────────────────────────────────────────

const ORAMA_DIR = join(AUG_DIR, "orama");

function oramaPath(profileId: string): string {
  return safeOramaPath(profileId, ".msp");
}

function safeOramaPath(profileId: string, extension: ".msp" | ".dim"): string {
  const id = ProfileIdSchema.parse(profileId);
  const baseDir = resolve(ORAMA_DIR);
  const filePath = resolve(baseDir, `${id}${extension}`);
  if (!filePath.startsWith(`${baseDir}${sep}`)) {
    throw new Error(`非法 Profile ID：${profileId}`);
  }
  return filePath;
}

function ensureOramaDir(): void {
  if (!existsSync(ORAMA_DIR)) mkdirSync(ORAMA_DIR, { recursive: true });
}

// ── Orama DB 工厂（schema 含 vector[dim]）──────────────────

async function createOramaDb(dim: number): Promise<AnyOrama> {
  return create({
    schema: {
      id: "string",
      pageContent: "string",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      embedding: `vector[${dim}]` as any,
      url: "string",
      path: "string",
      source_type: "string",
    },
  });
}

// ── 持久化读写 ────────────────────────────────────────────

export function getDimPath(profileId: string): string {
  return safeOramaPath(profileId, ".dim");
}


export async function loadOramaDb(profileId: string): Promise<{ db: AnyOrama; dim: number; isNew: boolean }> {
  const filePath = oramaPath(profileId);
  const dimPath = getDimPath(profileId);
  if (existsSync(filePath) && existsSync(dimPath)) {
    const db = await restoreFromFile("binary", filePath) as AnyOrama;
    const dim = parseInt(readFileSync(dimPath, "utf-8").split(":")[0], 10);
    if (isNaN(dim) || dim <= 0) throw new Error(`.dim 文件损坏（${dimPath}），请运行 contentaug init 重建索引。`);
    return { db, dim, isNew: false };
  }
  const dim = 384;
  const db = await createOramaDb(dim);
  return { db, dim, isNew: true };
}

async function saveOramaDb(db: AnyOrama, profileId: string, dim: number, chunkCount: number, model: string): Promise<void> {
  ensureOramaDir();
  await persistToFile(db, "binary", oramaPath(profileId));
  writeFileSync(getDimPath(profileId), `${dim}:${chunkCount}:${model}`, "utf-8");
}

export function clearOramaDb(profileId: string): void {
  const filePath = oramaPath(profileId);
  const dimPath = getDimPath(profileId);
  if (existsSync(filePath)) rmSync(filePath);
  if (existsSync(dimPath)) rmSync(dimPath);
}

// .dim 文件格式："{dim}:{chunkCount}:{model}"
export function getChunkCount(profileId: string): number {
  const dimPath = getDimPath(profileId);
  if (!existsSync(dimPath)) return 0;
  try {
    const parts = readFileSync(dimPath, "utf-8").split(":");
    return parts[1] ? parseInt(parts[1], 10) : 0;
  } catch {
    return 0;
  }
}

// ── Embedding 工厂 ────────────────────────────────────────
// 使用 bge-small-en-v1.5（本地 Transformers.js，384 维）

interface Embeddings {
  embedQuery(text: string): Promise<number[]>;
  embedDocuments(texts: string[]): Promise<number[][]>;
}

class LocalTransformersEmbeddings implements Embeddings {
  private extractorPromise: Promise<import("@xenova/transformers").FeatureExtractionPipelineType> | null = null;

  constructor(private readonly model: string) {}

  private async getExtractor(): Promise<import("@xenova/transformers").FeatureExtractionPipelineType> {
    if (!this.extractorPromise) {
      this.extractorPromise = import("@xenova/transformers").then(({ pipeline }) =>
        pipeline("feature-extraction", this.model)
      );
    }
    return this.extractorPromise;
  }

  private tensorToVectors(tensor: import("@xenova/transformers").Tensor): number[][] {
    if (tensor.dims.length !== 2) {
      throw new Error(`Unexpected embedding tensor shape: [${tensor.dims.join(", ")}]`);
    }
    const [rows, cols] = tensor.dims;
    const data = Array.from(tensor.data, Number);
    const vectors: number[][] = [];
    for (let i = 0; i < rows; i += 1) {
      vectors.push(data.slice(i * cols, (i + 1) * cols));
    }
    return vectors;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const extractor = await this.getExtractor();
    const output = await extractor(texts, { pooling: "mean", normalize: true });
    return this.tensorToVectors(output);
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.embedDocuments([text]);
    return vector;
  }
}

async function createEmbeddings(): Promise<Embeddings> {
  return new LocalTransformersEmbeddings("Xenova/bge-small-en-v1.5");
}

// Embedding 单例，索引写入与向量检索共用
let cachedEmbedder: Awaited<ReturnType<typeof createEmbeddings>> | null = null;

async function getEmbedder() {
  if (!cachedEmbedder) cachedEmbedder = await createEmbeddings();
  return cachedEmbedder;
}

export async function getQueryEmbedding(text: string): Promise<number[]> {
  return (await getEmbedder()).embedQuery(text);
}

// ── 文档切块 + 存入 Orama ─────────────────────────────────

export async function addDocumentsToIndex(
  profileId: string,
  rawDocs: Document[]
): Promise<void> {
  if (rawDocs.length === 0) return;

  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: 512,
    chunkOverlap: 64,
  });
  const chunks = await splitter.splitDocuments(rawDocs);
  if (chunks.length === 0) return;

  const embedder = await getEmbedder();
  const texts = chunks.map((c) => c.pageContent);

  const BATCH_SIZE = 32;
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const batchVectors = await embedder.embedDocuments(batch);
    vectors.push(...batchVectors);
    const done = Math.min(i + BATCH_SIZE, texts.length);
    console.log(`  向量化进度：${done} / ${texts.length} chunks`);
  }

  const newDim = vectors[0].length;
  const model = "bge-small-en-v1.5";

  // 加载已有索引（或新建），检查维度一致性
  const { db, dim: savedDim, isNew } = await loadOramaDb(profileId);
  if (!isNew && savedDim !== newDim) {
    throw new Error(
      `向量维度不匹配：当前 Embedding 模型产生 ${newDim} 维向量，` +
      `但已有索引使用 ${savedDim} 维。请先运行 contentaug init 重建索引。`
    );
  }
  const dim = isNew ? newDim : savedDim;

  const rows = chunks.map((chunk, i) => ({
    id: `${profileId}-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`,
    pageContent: chunk.pageContent,
    embedding: vectors[i],
    url: (chunk.metadata["url"] as string) ?? "",
    path: (chunk.metadata["path"] as string) ?? "",
    source_type: (chunk.metadata["source_type"] as string) ?? "",
  }));

  await insertMultiple(db, rows as never[]);
  const existingCount = isNew ? 0 : getChunkCount(profileId);
  await saveOramaDb(db, profileId, dim, existingCount + rows.length, model);
}

// ── OpenAPI Spec → Document[] ─────────────────────────────

export function openApiToDocuments(
  spec: Record<string, unknown>,
  profileId: string
): Document[] {
  const paths = spec.paths as Record<string, Record<string, unknown>> | undefined;
  if (!paths) return [];

  const servers = spec.servers as Array<{ url: string }> | undefined;
  const baseUrl = servers?.[0]?.url?.replace(/\/$/, "") ?? "";

  const docs: Document[] = [];

  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (typeof operation !== "object" || !operation) continue;
      const op = operation as Record<string, unknown>;

      // 提取 requestBody schema（取第一个 media type 的 schema，通常为 application/json）
      const requestBody = op["requestBody"] as Record<string, unknown> | undefined;
      let requestBodyStr = "";
      if (requestBody) {
        const content = requestBody["content"] as Record<string, { schema?: unknown }> | undefined;
        const firstSchema = content ? Object.values(content)[0]?.schema : undefined;
        requestBodyStr = `RequestBody: ${JSON.stringify(firstSchema ?? requestBody)}`;
      }

      const pageContent = [
        `[${method.toUpperCase()}] ${path}`,
        `Summary: ${op["summary"] ?? ""}`,
        `Description: ${op["description"] ?? ""}`,
        `Parameters: ${JSON.stringify(op["parameters"] ?? [])}`,
        requestBodyStr,
        `Responses: ${Object.keys((op["responses"] as object) ?? {}).join(", ")}`,
      ].filter(Boolean).join("\n");

      docs.push(
        new Document({
          pageContent,
          metadata: {
            profile: profileId,
            source_type: "openapi",
            method: method.toUpperCase(),
            path,
            url: baseUrl ? `${baseUrl}${path}` : path,
            tags: (op["tags"] as string[]) ?? [],
          },
        })
      );
    }
  }

  return docs;
}

// ── GitHub 仓库文档 → Document[] ─────────────────────────

export function repoDocsToDocuments(
  repoDocs: Array<{ content: string; url: string; source: string; path: string }>,
  profileId: string
): Document[] {
  return repoDocs.map(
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
  );
}
