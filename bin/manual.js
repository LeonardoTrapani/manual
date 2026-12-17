#!/usr/bin/env node
// The Node standalone server and its CLI were removed in 0.1.0-alpha.2: whoever still starts them
// is told where Manual runs now.
process.stderr
  .write(`The Node standalone server was removed. Self-host on your own Cloudflare account: see docs/SETUP.md.
To install the agent skill, copy skills/manual/SKILL.md to manual/SKILL.md in your agent's skills directory.
`);

process.exitCode = 1;
