/* Starts its own network-disabled, volume-free PostgreSQL container. */
const assert = require('node:assert/strict');
const { spawn, execFileSync, spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const root = resolve(__dirname, '../..');
const name = `fin008c1-disposable-${process.pid}`;
const image = 'postgres:17-alpine';
const args = ['exec', '-i', name, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'];
const read = (file) => readFileSync(resolve(root, file), 'utf8');
function psql(sql) {
  return execFileSync('docker', args, { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}
function waitForText(child, text, timeout = 30000, accept = (output) => output.includes(text)) {
  return new Promise((resolveWait, reject) => {
    let output = '';
    const timer = setTimeout(() => { cleanup(); reject(new Error(`Timed out waiting for ${text}: ${output}`)); }, timeout);
    const onData = (chunk) => {
      output += chunk.toString();
      if (accept(output)) { cleanup(); resolveWait(output); }
    };
    const onExit = (code) => { cleanup(); reject(new Error(`Process exited ${code}: ${output}`)); };
    function cleanup() { clearTimeout(timer); child.stdout.off('data', onData); child.stderr.off('data', onData); child.off('exit', onExit); }
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', onExit);
  });
}
function waitForExit(child) {
  return new Promise((resolveWait, reject) => {
    let stderr = '';
    child.stderr.on('data', (data) => { stderr += data.toString(); });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolveWait() : reject(new Error(`psql exited ${code}: ${stderr}`)));
  });
}

async function main() {
  let started = false;
  let logs;
  let first;
  let second;
  try {
    execFileSync('docker', ['run', '--detach', '--rm', '--network', 'none', '--name', name,
      '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', image], { stdio: 'pipe' });
    started = true;
    logs = spawn('docker', ['logs', '--follow', name]);
    await waitForText(logs, 'final PostgreSQL startup', 30000, (output) => {
      const initialized = output.indexOf('PostgreSQL init process complete');
      return initialized >= 0 && output.indexOf('database system is ready to accept connections', initialized) >= 0;
    });
    logs.kill();

    const migration = read('supabase/migrations/199_fin_fix_008c1_stripe_route_balance_sync.sql');
    const missing = spawnSync('docker', args, { input: migration, encoding: 'utf8' });
    assert.notEqual(missing.status, 0, 'migration must reject an absent existing function');
    assert.match(missing.stderr, /requires the existing route synchronization function/);
    psql(read('supabase/tests/199_fin_fix_008c1_fixture.sql'));
    psql(migration);
    psql(read('supabase/tests/199_fin_fix_008c1_assertions.sql'));

    const booking = '00000000-0000-4000-8000-000000000003';
    first = spawn('docker', args);
    const firstReady = waitForText(first, 'FIRST_LOCK_HELD');
    first.stdin.write(`BEGIN; SELECT public.sync_booking_route_stops_after_external_payment('${booking}');\n\\echo FIRST_LOCK_HELD\n`);
    await firstReady;
    const blocked = spawnSync('docker', args, {
      input: `set lock_timeout = '500ms'; select public.sync_booking_route_stops_after_external_payment('${booking}');`,
      encoding: 'utf8',
    });
    assert.notEqual(blocked.status, 0, 'second session should wait on the booking lock');
    assert.match(blocked.stderr, /lock timeout/i);

    second = spawn('docker', args);
    const secondReady = waitForText(second, 'SECOND_START');
    second.stdin.write(`SET application_name = 'fin008c1-second';\n\\echo SECOND_START\nSELECT public.sync_booking_route_stops_after_external_payment('${booking}');\n`);
    await secondReady;
    const deadline = Date.now() + 10000;
    let waiting = false;
    while (Date.now() < deadline) {
      const state = psql("select count(*) from pg_stat_activity where application_name = 'fin008c1-second' and wait_event_type = 'Lock' and cardinality(pg_blocking_pids(pid)) > 0;");
      if (/\n\s*1\s*\n/.test(state)) { waiting = true; break; }
    }
    assert.ok(waiting, 'second sync did not block behind the first transaction');
    const firstExit = waitForExit(first);
    const secondExit = waitForExit(second);
    first.stdin.end(`UPDATE public.bookings SET balance_due = 37 WHERE id = '${booking}'; COMMIT;\n`);
    second.stdin.end();
    await Promise.all([firstExit, secondExit]);
    psql(`do $$ begin
      if (select count(*) from public.route_stops where booking_id = '${booking}' and stop_type = 'delivery' and status = 'scheduled' and balance_due = 37) <> 1
      or (select count(*) from public.route_stops where booking_id = '${booking}' and stop_type = 'pickup' and status = 'scheduled') <> 1
      then raise exception 'concurrent calls created duplicate or incorrect stops'; end if;
      end $$;`);
    console.log('PASS: migration prerequisite, ACL, result contract, balances, history, creation, idempotency, and concurrent booking-row lock');
  } finally {
    if (logs) logs.kill();
    if (first) first.kill();
    if (second) second.kill();
    if (started) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });