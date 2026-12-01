// Generates .codex/agents/*.toml from .claude/agents/*.md.
// Usage: node scripts/sync-codex-agents.mjs
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const SRC = ".claude/agents";
const DST = ".codex/agents";

// Claude model alias -> Codex model. Sonnet maps by role: readers vs. agents that write.
const MODEL = {
  fable: "gpt-6-astra",
  opus: "gpt-6.1-sol",
  inherit: "gpt-6.1-sol",
};

function parse(text, file) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${file}: missing frontmatter`);
  const meta = {};
  for (const line of match[1].split("\n")) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    meta[line.slice(0, i).trim()] = line
      .slice(i + 1)
      .trim()
      .replace(/^"(.*)"$/, "$1");
  }
  return { meta, body: match[2].replace(/^\n+|\n+$/g, "") };
}

function toToml(file, { meta, body }) {
  const tools = new Set((meta.tools ?? "").split(",").map((t) => t.trim()));
  const writes = tools.has("Write") || tools.has("Edit");
  const claudeModel = meta.model ?? "inherit";
  const model =
    claudeModel === "sonnet"
      ? writes
        ? "gpt-6.1-sol"
        : "gpt-6-luna"
      : MODEL[claudeModel];
  if (!model) throw new Error(`${file}: no Codex model for "${claudeModel}"`);
  if (body.includes("'''"))
    throw new Error(`${file}: body contains ''' and cannot be a TOML literal`);
  const description = meta.description
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
  return [
    `# Generated from .claude/agents/${file} by scripts/sync-codex-agents.mjs. Do not edit.`,
    `name = "${meta.name}"`,
    `description = "${description}"`,
    `model = "${model}"`,
    `model_reasoning_effort = "${meta.effort || "medium"}"`,
    `sandbox_mode = "${writes ? "workspace-write" : "read-only"}"`,
    `developer_instructions = '''`,
    body,
    `'''`,
    "",
  ].join("\n");
}

mkdirSync(DST, { recursive: true });
for (const file of readdirSync(SRC)
  .filter((f) => f.endsWith(".md"))
  .sort()) {
  const agent = parse(readFileSync(join(SRC, file), "utf8"), file);
  writeFileSync(join(DST, file.replace(/\.md$/, ".toml")), toToml(file, agent));
  console.log(`${DST}/${file.replace(/\.md$/, ".toml")}`);
}
