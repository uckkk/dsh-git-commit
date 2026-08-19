// dsh-git-commit — Git 提交助手（DeepSeek Harness）。
// 基于 git 仓库分析：生成规范化的 Conventional Commits 提交信息、按提交历史生成
// CHANGELOG、并按语义化版本规则建议下一个版本号。纯 Node + git，无网络。
import { defineTool } from "@deepseek-ai/dsh-tools";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const name = "Git 提交助手";
const inject = ["tools"];

const execFileAsync = promisify(execFile);

async function git(args, cwd) {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 20 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    throw new Error(`git ${args.join(" ")} 失败：${(e.stderr || e.message || "").toString().slice(0, 300)}`);
  }
}

function classifyFile(file) {
  if (/\.(md|txt|rst)$/i.test(file) || /^(docs?|readme|changelog|license|contributing)/i.test(file)) return "docs";
  if (/(test|spec|__tests__)/i.test(file) && /\.(js|ts|jsx|tsx|py|go|java|rb|rs)$/i.test(file)) return "test";
  if (/package(-lock)?\.json$|pnpm-lock|yarn\.lock|\.ya?ml$|\.toml$|\.config\.|\.gitignore/i.test(file)) return "chore";
  if (/\.(css|scss|less|html|svelte|vue)$/i.test(file)) return "style";
  return "code";
}

function pickType(categories) {
  const has = (c) => categories.includes(c);
  if (has("code")) {
    return "code"; // 由调用方再区分 feat/fix
  }
  if (has("test")) return "test";
  if (has("docs")) return "docs";
  if (has("style")) return "style";
  if (has("chore")) return "chore";
  return "chore";
}

function conventionalType(kind, isNewCode) {
  if (kind === "code") return isNewCode ? "feat" : "fix";
  if (kind === "test") return "test";
  if (kind === "docs") return "docs";
  if (kind === "style") return "style";
  return "chore";
}

function shortSubject(file) {
  const base = file.split("/").pop().replace(/\.(js|ts|jsx|tsx|py|go|java|rb|rs|md|json|ya?ml|css|scss|html)$/i, "");
  return base || file;
}

async function analyzeChanges(cwd) {
  const status = await git(["status", "--porcelain"], cwd);
  const lines = status.split("\n").map((l) => l.trim()).filter(Boolean);
  const files = lines.map((l) => {
    const x = l[0], y = l[1] || " ";
    const file = l.slice(3).trim();
    const isNew = x === "A" || x === "?" || (x === " " && y === "?");
    return { file, isNew, category: classifyFile(file) };
  });
  return { lines: lines.length, files };
}

async function apply(ctx, _config) {
  ctx.tools.register(defineTool({
    name: "suggest_commit",
    description:
      "分析当前 git 仓库的变更（`git status`），按 Conventional Commits 规范生成一条提交信息建议（类型 + 摘要 + 变更文件清单）。变更类型按文件分类自动判断（新代码→feat、改代码→fix、测试→test、文档→docs、配置→chore 等）。用于规范提交。`cwd` 传仓库路径，默认当前工作目录。",
    parameters: {
      cwd: { type: "string", description: "git 仓库路径，默认当前工作目录。" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false,
        properties: {
          type: { type: "string", required: true },
          subject: { type: "string", required: true },
          message: { type: "string", required: true },
          changedFiles: { type: "integer", required: true },
          fileList: { type: "array", required: true, items: { type: "string" } },
        },
      },
      render: (_args, value) => [{ type: "text", text: `建议提交信息：\n\n${value.message}` }],
    },
    execute: async (args) => {
      const cwd = args.cwd || process.cwd();
      const { lines, files } = await analyzeChanges(cwd);
      if (lines === 0) throw new Error("工作区没有变更可提交");
      const categories = files.map((f) => f.category);
      const kind = pickType(categories);
      const hasNewCode = files.some((f) => f.category === "code" && f.isNew);
      const type = conventionalType(kind, hasNewCode);
      const codeFiles = files.filter((f) => f.category === "code");
      const anchor = (codeFiles[0] || files[0]).file;
      const subject = `${type}: ${hasNewCode ? "add " : "update "}${shortSubject(anchor)}`;
      const body = files.map((f) => `- ${f.isNew ? "新增" : "修改"} ${f.file}`).join("\n");
      return {
        type,
        subject,
        message: `${subject}\n\n${body}`,
        changedFiles: files.length,
        fileList: files.map((f) => f.file),
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "generate_changelog",
    description:
      "读取 git 提交历史（Conventional Commits 格式），按类型分组（Features / Fixes / Docs / Chores 等）生成 CHANGELOG.md 内容。可指定 `since`（如某个 tag 或 commit，只统计其之后的提交）。`outFile` 传输出文件路径，留空则只返回内容不落盘。用于发布时自动整理变更日志。",
    parameters: {
      cwd: { type: "string", description: "git 仓库路径，默认当前工作目录。" },
      since: { type: "string", description: "起始点（tag 或 commit），只统计其之后的提交；留空统计全部。" },
      outFile: { type: "string", description: "输出文件路径（如 CHANGELOG.md），留空不落盘。" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false,
        properties: {
          content: { type: "string", required: true },
          commitCount: { type: "integer", required: true },
          written: { type: "boolean", required: true },
        },
      },
      render: (_args, value) => [{ type: "text", text: value.content.slice(0, 2000) + (value.content.length > 2000 ? "\n…（截断）" : "") }],
    },
    execute: async (args) => {
      const cwd = args.cwd || process.cwd();
      const logArgs = args.since ? ["log", `${args.since}..HEAD`, "--pretty=format:%s"] : ["log", "--pretty=format:%s"];
      const log = await git(logArgs, cwd);
      const commits = log.split("\n").filter(Boolean);
      const groups = { feat: [], fix: [], docs: [], chore: [], test: [], style: [], refactor: [], other: [] };
      for (const c of commits) {
        const m = /^(\w+)(?:\([^)]*\))?[!]?:/.exec(c);
        const type = m ? m[1] : "other";
        (groups[type] || groups.other).push(c);
      }
      const title = `# Changelog\n\n`;
      const sections = [
        ["feat", "Features"],
        ["fix", "Fixes"],
        ["docs", "Docs"],
        ["test", "Tests"],
        ["chore", "Chores"],
        ["style", "Style"],
        ["refactor", "Refactor"],
        ["other", "Other"],
      ].filter(([k]) => groups[k]?.length).map(([k, label]) => `## ${label}\n\n${groups[k].map((c) => `- ${c}`).join("\n")}`);
      const content = title + sections.join("\n\n") + "\n";
      let written = false;
      if (args.outFile) {
        await mkdir(join(cwd, args.outFile).replace(/\/[^/]+$/, "") || ".", { recursive: true }).catch(() => {});
        await writeFile(join(cwd, args.outFile), content, "utf8");
        written = true;
      }
      return { content, commitCount: commits.length, written };
    },
  }));

  ctx.tools.register(defineTool({
    name: "suggest_version",
    description:
      "按语义化版本（SemVer）规则建议下一个版本号：分析自最近一个 tag 以来的提交，有 `BREAKING CHANGE` 或 `!:` 建议 major，有 feat 建议 minor，只有 fix/docs/chore 建议 patch。`cwd` 传仓库路径，`current` 传当前版本号（留空则读最近 tag）。",
    parameters: {
      cwd: { type: "string", description: "git 仓库路径，默认当前工作目录。" },
      current: { type: "string", description: "当前版本号（如 1.2.3），留空读最近 tag。" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false,
        properties: {
          current: { type: "string", required: true },
          suggested: { type: "string", required: true },
          bump: { type: "string", required: true },
          reason: { type: "string", required: true },
        },
      },
      render: (_args, value) => [{ type: "text", text: `建议版本：${value.current} → ${value.suggested}（${value.bump}）。原因：${value.reason}` }],
    },
    execute: async (args) => {
      const cwd = args.cwd || process.cwd();
      let current = args.current;
      if (!current) {
        try { current = (await git(["describe", "--tags", "--abbrev=0"], cwd)).trim().replace(/^v/, ""); } catch {}
        if (!current) current = "0.1.0";
      }
      let log = "";
      try { log = await git(["log", "--pretty=format:%s%x09%b", "HEAD"], cwd); } catch {}
      // 只统计最近 tag 之后的（粗略：有 tag 则用 describe 的范围）
      try {
        const lastTag = (await git(["describe", "--tags", "--abbrev=0"], cwd)).trim();
        log = await git(["log", `${lastTag}..HEAD`, "--pretty=format:%s%x09%b"], cwd);
      } catch {}
      const hasBreaking = /BREAKING[ -]CHANGE|!:/i.test(log);
      const hasFeat = /^feat(\([^)]*\))?[!]?:/m.test(log);
      const parts = current.split(".").map((n) => parseInt(n, 10) || 0);
      let bump, suggested;
      if (hasBreaking) { bump = "major"; suggested = `${parts[0] + 1}.0.0`; }
      else if (hasFeat) { bump = "minor"; suggested = `${parts[0]}.${parts[1] + 1}.0`; }
      else { bump = "patch"; suggested = `${parts[0]}.${parts[1]}.${parts[2] + 1}`; }
      const reason = hasBreaking ? "检测到 BREAKING CHANGE" : hasFeat ? "检测到 feat 提交" : "仅有 fix/docs/chore 类提交";
      return { current, suggested, bump, reason };
    },
  }));
}

export { apply, inject, name };
