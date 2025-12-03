#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

function parseArgs(argv) {
  const result = {
    repo: null,
  };

  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === "--repo" || arg === "-r") {
      result.repo = argv[i + 1];
      i += 1;
    }
  }

  return result;
}

async function ensureRepoDir(repoPath) {
  try {
    const stat = await fs.stat(repoPath);

    if (!stat.isDirectory()) {
      throw new Error("路径不是目录");
    }
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    throw new Error(`仓库路径不存在或无法访问: ${repoPath} (${message})`);
  }
}

function createPathResolver(repoRoot) {
  const root = path.resolve(repoRoot);

  return function resolveInRepo(relativePath) {
    const normalized = relativePath.replace(/^[\\/]+/, "");
    const full = path.resolve(root, normalized);

    if (full !== root && !full.startsWith(root + path.sep)) {
      throw new Error("访问路径超出仓库根目录");
    }

    return {
      full,
      relative: normalized || ".",
    };
  };
}

async function listFilesRecursive(rootDir, pattern) {
  const files = [];

  async function walk(dirRel) {
    const dirFull = path.join(rootDir, dirRel);
    const entries = await fs.readdir(dirFull, { withFileTypes: true });

    for (const entry of entries) {
      const rel = path.join(dirRel, entry.name);
      const full = path.join(dirFull, entry.name);

      if (entry.isDirectory()) {
        if ([".git", "node_modules", ".idea", ".vscode"].includes(entry.name)) {
          continue;
        }

        await walk(rel);
      } else if (entry.isFile()) {
        if (pattern && !rel.includes(pattern)) {
          continue;
        }

        files.push({
          path: rel,
          full,
        });
      }
    }
  }

  await walk(".");
  return files;
}

function isLikelyTextFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();

  // 常见二进制或无需全文检索的文件类型
  const binaryExtensions = [
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".bmp",
    ".ico",
    ".pdf",
    ".zip",
    ".rar",
    ".7z",
    ".tar",
    ".gz",
    ".tgz",
    ".jar",
    ".apk",
    ".so",
    ".dll",
    ".dylib",
  ];

  if (binaryExtensions.includes(ext)) {
    return false;
  }

  return true;
}

async function discoverDomains(rootDir) {
  const domains = [];

  let entries;

  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    throw new Error(`读取知识库根目录失败: ${rootDir} (${message})`);
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    if (entry.name.startsWith(".")) {
      continue;
    }

    if (["node_modules", ".git"].includes(entry.name)) {
      continue;
    }

    domains.push({
      name: entry.name,
      path: path.join(rootDir, entry.name),
    });
  }

  // 如果根目录下没有任何子目录，则把根目录本身视为一个知识库域
  if (domains.length === 0) {
    domains.push({
      name: path.basename(rootDir) || "root",
      path: rootDir,
    });
  }

  return domains;
}

async function main() {
  const args = parseArgs(process.argv);
  const repoPath = path.resolve(args.repo || process.cwd());

  await ensureRepoDir(repoPath);

  const resolveInRepo = createPathResolver(repoPath);

  const server = new McpServer({
    name: "local-repo-mcp",
    version: "0.1.0",
  });

  server.registerTool(
    "get-docs",
    {
      title: "Get docs from local knowledge bases",
      description:
        "根据自然语言问题，在所有知识库子目录（例如 picasso 等）中按关键字搜索文本文件，返回按域聚合的文档片段列表，用于作为外置知识库上下文。",
      inputSchema: {
        query: z.string(),
        maxResults: z.number().int().positive().optional(),
      },
      outputSchema: {
        query: z.string(),
        results: z.array(
          z.object({
            domain: z.string(),
            file: z.string(),
            line: z.number(),
            snippet: z.string(),
          })
        ),
      },
    },
    async ({ query, maxResults }) => {
      console.error("aaa");

      const limit = maxResults && Number.isFinite(maxResults) ? maxResults : 20;
      const domains = await discoverDomains(repoPath);
      const results = [];

      const loweredQuery = query.toLowerCase();

      outer: for (const domain of domains) {
        const files = await listFilesRecursive(domain.path, undefined);

        for (const file of files) {
          if (!isLikelyTextFile(file.full)) {
            continue;
          }

          let content;

          try {
            content = await fs.readFile(file.full, "utf8");
          } catch {
            // 非 UTF-8 或读取失败的文件直接跳过
            continue;
          }

          const lines = content.split(/\r?\n/);

          for (let i = 0; i < lines.length; i += 1) {
            if (!lines[i].toLowerCase().includes(loweredQuery)) {
              continue;
            }

            const start = Math.max(0, i - 2);
            const end = Math.min(lines.length, i + 3);
            const snippet = lines.slice(start, end).join("\n");

            results.push({
              domain: domain.name,
              file: path.relative(domain.path, file.full),
              line: i + 1,
              snippet,
            });

            if (results.length >= limit) {
              break outer;
            }
          }
        }
      }

      const output = {
        query,
        results,
      };

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(output, null, 2),
          },
        ],
        structuredContent: output,
      };
    }
  );

  server.registerTool(
    "read-file",
    {
      title: "Read file from repo",
      description:
        '按相对仓库根目录的路径读取单个文件内容，例如 "README.md" 或 "src/index.ts"。',
      inputSchema: {
        path: z.string(),
      },
      outputSchema: {
        path: z.string(),
        content: z.string(),
      },
    },
    async ({ path: relativePath }) => {
      const { full, relative } = resolveInRepo(relativePath);

      let content;

      try {
        content = await fs.readFile(full, "utf8");
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        throw new Error(`读取文件失败: ${relative} (${message})`);
      }

      const output = {
        path: relative,
        content,
      };

      return {
        content: [
          {
            type: "text",
            text: content,
          },
        ],
        structuredContent: output,
      };
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  const message = error && error.message ? error.message : String(error);
  // MCP 客户端一般会把 stderr 记录到日志
  console.error("[local-repo-mcp] fatal error:", message);
  process.exit(1);
});
