# Installing Kolid Skills & MCP in `omp` (Oh My Pi) and `agy` (Google Antigravity)

Kolid keeps one canonical set of skills (`skills/kolid*`) and one MCP server (`kolid mcp` / `kolid mcp --http`) so both `omp` and `agy` share the exact same workflow without duplicating rules.

## 1. Skills Included (All `< 75` lines to stay well inside `agy`'s 20k budget)
- `skills/kolid/SKILL.md` — Core 5 MCP tools & hard rules
- `skills/kolid-slice/SKILL.md` — Matt Pocock vertical tracer-bullet slicing
- `skills/kolid-build/SKILL.md` — pstack investigation, TDD & verification
- `skills/kolid-review/SKILL.md` — Osmani 5-axis review & Anti-Rationalization
- `skills/kolid-qa/SKILL.md` — gstack real runtime QA & regression tests

## 2. Wiring into `omp` (Oh My Pi)

### Copy / Symlink Skills (Project or Global)
```fish
# Global (all repos)
mkdir -p ~/.omp/agent/skills
for s in kolid kolid-slice kolid-build kolid-review kolid-qa
  ln -sfn (pwd)/skills/$s ~/.omp/agent/skills/$s
end
```

### Register Kolid MCP (`~/.omp/agent/mcp.json` or project `.mcp.json`)
```json
{
  "mcpServers": {
    "kolid": {
      "command": "kolid",
      "args": ["mcp"]
    }
  }
}
```

## 3. Wiring into `agy` (Google Antigravity)

### Copy / Symlink Skills (Project `.agents/skills/` or Global `~/.gemini/config/skills/`)
```fish
# Global (shared across Antigravity App & agy CLI)
mkdir -p ~/.gemini/config/skills
for s in kolid kolid-slice kolid-build kolid-review kolid-qa
  ln -sfn (pwd)/skills/$s ~/.gemini/config/skills/$s
end
```

### Register Kolid MCP (`~/.gemini/config/mcp_config.json` or project `.agents/mcp_config.json`)
- **Single session (stdio):**
```json
{
  "mcpServers": {
    "kolid": {
      "command": "kolid",
      "args": ["mcp"]
    }
  }
}
```
- **Parallel `/swarm` worktrees (Stateless HTTP — 1 shared process):**
  Run `kolid mcp --http 3847` once, then point `serverUrl` to `http://127.0.0.1:3847/mcp`.

> Note: Because `omp` and `agy` evolve their hook/extension schemas independently, Kolid keeps `kolid init` focused on repo-local safety (`kolid.json`, `.gitattributes`) and provides this explicit setup guide instead of mutating external tool configs blindly.
