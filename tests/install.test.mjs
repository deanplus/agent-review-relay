import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../skills/agent-review-relay', import.meta.url)));
test('transport matches the reviewed pin and every reference stays inside the Skill', () => {
  const vendor = join(root,'scripts','vendor');
  const bytes = readFileSync(join(vendor,'local_cli_transport.mts'));
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest,'aeacdb8cb0b98c7d6a76f7f2eaf089606e703efcddbc37cb1437d5024f00d9c9');
  assert.ok(readFileSync(join(vendor,'UPSTREAM.md'),'utf8').includes(digest));
  const seen = new Set();
  function visit(path) {
    if (seen.has(path)) return;
    seen.add(path);
    const text = readFileSync(path,'utf8');
    for(const [,ref] of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      const target = realpathSync(join(dirname(path),ref));
      assert.ok(target.startsWith(root+sep));
      if (target.endsWith('.md')) visit(target);
    }
  }
  visit(join(root,'SKILL.md'));
  for (const name of ['workflow','profile','handoff','archive','dispatch','local-cli']) {
    assert.ok(seen.has(join(root,'references',name+'.md')));
  }
  for (const name of ['relay','cross-review','review-archive']) assert.ok(existsSync(join(root,'scripts',name+'.mts')));
});
