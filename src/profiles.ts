import { z } from "zod";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";

export const AUG_DIR = join(homedir(), ".contentaug");
export const PROFILES_PATH = join(AUG_DIR, "profiles.json");
const ACTIVE_PROFILE_PATH = join(AUG_DIR, "active_profile");
export const ProfileIdSchema = z
  .string()
  .regex(/^[a-z0-9_-]+$/, "Profile ID 只允许小写字母、数字、连字符和下划线");

// ── Source schemas ────────────────────────────────────────

const BaseSource = {
  id: z.string(),
  description: z.string(),
  locked: z.boolean().default(false),
  addedAt: z.string().optional(),
};

export const SourceSchema = z.discriminatedUnion("type", [
  z.object({
    ...BaseSource,
    type: z.literal("url"),
    url: z.string().url(),
  }),
  z.object({
    ...BaseSource,
    type: z.literal("git-repo"),
    url: z.string(),
    paths: z.array(z.string()),
    parser: z.enum(["openapi"]).optional(),
  }),
]);

export const ProfileSchema = z.object({
  id: ProfileIdSchema,
  name: z.string(),
  description: z.string(),
  sources: z.array(SourceSchema),
});

export const ProfilesFileSchema = z.object({
  version: z.literal("1"),
  profiles: z.array(ProfileSchema),
});

export type Source = z.infer<typeof SourceSchema>;
export type Profile = z.infer<typeof ProfileSchema>;
export type ProfilesFile = z.infer<typeof ProfilesFileSchema>;

// ── 初始化目录 ────────────────────────────────────────────

export function ensureAugDir(): void {
  if (!existsSync(AUG_DIR)) {
    mkdirSync(AUG_DIR, { recursive: true });
  }
}

// ── 读写操作 ──────────────────────────────────────────────

export function loadProfiles(): ProfilesFile {
  if (!existsSync(PROFILES_PATH)) {
    throw new Error(
      `profiles.json 不存在，请先运行：contentaug init\n期望路径：${PROFILES_PATH}`
    );
  }
  const raw = readFileSync(PROFILES_PATH, "utf-8");
  return ProfilesFileSchema.parse(JSON.parse(raw));
}

export function saveProfiles(file: ProfilesFile): void {
  ensureAugDir();
  writeFileSync(PROFILES_PATH, JSON.stringify(file, null, 2), "utf-8");
}

export function getProfile(profileId: string): Profile {
  ProfileIdSchema.parse(profileId);
  const { profiles } = loadProfiles();
  const profile = profiles.find((p) => p.id === profileId);
  if (!profile) {
    const available = profiles.map((p) => p.id).join(", ");
    throw new Error(`Profile "${profileId}" 不存在。可用 profiles：${available}`);
  }
  return profile;
}

export function getActiveProfile(): string {
  if (!existsSync(ACTIVE_PROFILE_PATH)) return "default";
  return readFileSync(ACTIVE_PROFILE_PATH, "utf-8").trim();
}

export function setActiveProfile(profileId: string): void {
  getProfile(profileId); // 校验 Profile 存在
  ensureAugDir();
  writeFileSync(ACTIVE_PROFILE_PATH, profileId, "utf-8");
}

export function addSourceToProfile(profileId: string, source: Source): void {
  const file = loadProfiles();
  const profile = file.profiles.find((p) => p.id === profileId);
  if (!profile) throw new Error(`Profile "${profileId}" 不存在`);
  // 防止重复添加
  const existingIds = profile.sources.map((s) => s.id);
  if (existingIds.includes(source.id)) {
    throw new Error(`来源 "${source.id}" 已存在于 profile "${profileId}" 中`);
  }
  profile.sources.push(source);
  saveProfiles(file);
}

// ── Git 仓库地址解析 ─────────────────────────────────────────
// 支持完整 URL（https://github.com/owner/repo）或短写（owner/repo，默认 github.com）

export interface GitRepoInfo {
  host: string;
  owner: string;
  repo: string;
}

export function parseGitRepoUrl(input: string): GitRepoInfo {
  try {
    const url = new URL(input);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length >= 2) {
      return { host: url.host, owner: parts[0], repo: parts[1] };
    }
  } catch { /* not a URL, try shorthand */ }

  const parts = input.split("/");
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { host: "github.com", owner: parts[0], repo: parts[1] };
  }
  throw new Error(
    `无效的仓库地址 "${input}"，支持格式：owner/repo 或 https://github.com/owner/repo`
  );
}

// ── 初始 profiles.json（首次生成时使用）────────────────────────

export const DEFAULT_PROFILE: Profile = {
  id: "default",
  name: "Default",
  description: "默认 Profile，可通过 contentaug add / add-repo 自由添加来源",
  sources: [],
};

export const EMPTY_PROFILES: ProfilesFile = {
  version: "1",
  profiles: [DEFAULT_PROFILE],
};
