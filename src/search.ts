import { Document } from "@langchain/core/documents";
import { search as oramaSearch } from "@orama/orama";
import { statSync } from "fs";
import { loadOramaDb, getQueryEmbedding, getDimPath } from "./index.js";

export interface QueryEngine {
  retrieve: (question: string, topN?: number) => Promise<Document[]>;
}

// ── Engine 构建 ───────────────────────────────────────────

export async function buildQueryEngine(profileId: string): Promise<QueryEngine> {
  const { db } = await loadOramaDb(profileId);

  return {
    async retrieve(question: string, topN = 5): Promise<Document[]> {
      const queryVec = await getQueryEmbedding(question);

      const results = await oramaSearch(db, {
        mode: "hybrid",
        term: question,
        vector: { value: queryVec, property: "embedding" },
        limit: topN,
      } as never);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (results as any).hits.map((hit: any) => {
        const doc = hit.document as {
          id: string;
          pageContent: string;
          url: string;
          path: string;
          source_type: string;
        };
        return new Document({
          pageContent: doc.pageContent,
          metadata: { url: doc.url, path: doc.path, source_type: doc.source_type },
        });
      });
    },
  };
}

// ── Engine 缓存（按 Profile ID + 文件修改时间）────────────────

interface CacheEntry {
  engine: QueryEngine;
  mtime: number; // .dim 文件的修改时间戳
}

const engineCache = new Map<string, CacheEntry>();

function getDimMtime(profileId: string): number {
  try {
    return statSync(getDimPath(profileId)).mtimeMs;
  } catch {
    return 0;
  }
}

export async function getEngine(profileId: string): Promise<QueryEngine> {
  const mtime = getDimMtime(profileId);
  const cached = engineCache.get(profileId);

  // 缓存命中且索引文件未更新，直接返回
  if (cached && cached.mtime === mtime) {
    return cached.engine;
  }

  // 索引有更新（或首次加载），重新从磁盘加载
  const engine = await buildQueryEngine(profileId);
  engineCache.set(profileId, { engine, mtime });
  return engine;
}

export function invalidateEngine(profileId: string): void {
  engineCache.delete(profileId);
}
