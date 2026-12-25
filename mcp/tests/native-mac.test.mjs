import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('native management refuses unsafe changes before touching launchd', {
  skip: process.platform === 'win32',
}, t => {
  const home = mkdtempSync(join(tmpdir(), 'native job '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const dir of ['scripts', 'src', 'Library/LaunchAgents']) mkdirSync(join(home, dir), { recursive: true });
  copyFileSync('scripts/native-mac.sh', join(home, 'scripts/native-mac.sh'));
  writeFileSync(join(home, 'src/server.mjs'), '');
  writeFileSync(join(home, 'Library/LaunchAgents/cn.nicken.browser-pods.native.plist'), '');
  const stub = (name, body) => writeFileSync(join(home, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  stub('uname', 'echo Darwin');
  stub('id', 'echo 501');
  stub('node', 'exit 0');
  stub('launchctl', `
    if [ "$1" = print ]; then
      echo "$PWD/src/server.mjs"
      echo "pid = 12345"
    else
      echo "$1" >> "$HOME/changes"
      exit 1
    fi`);
  stub('lsof', 'echo 12345');
  stub('curl', 'echo mock');
  stub('plutil', `
    if [ "$1" = -convert ]; then echo new > "$4"; exit 0; fi
    case "$2" in
      Label) echo cn.nicken.browser-pods.native ;;
      ProgramArguments.0) echo "$HOME/$NODE_PATH_IN_PLIST" ;;
      ProgramArguments.2) echo "$PWD/src/server.mjs" ;;
      runtime) echo native ;;
      ok) echo true ;;
      pods) echo "$PODS" ;;
      max) echo 3 ;;
    esac`);

  function refused(command, pods, node, expected) {
    const result = spawnSync('/bin/sh', ['scripts/native-mac.sh', command], {
      cwd: home, encoding: 'utf8',
      env: { HOME: home, PATH: home + ':/usr/bin:/bin', PODS: pods, NODE_PATH_IN_PLIST: node },
    });
    assert.equal(result.status, 1);
    assert.equal(existsSync(join(home, 'changes')), false, command + ' modified launchd');
    assert.match(result.stderr, expected);
  }
  for (const command of ['stop', 'restart', 'install', 'uninstall']) refused(command, '1', 'node', /仍有 1 个会话/);
  refused('restart', '0', 'missing', /Node.*install/);
});
