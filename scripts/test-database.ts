// Local Docker only; no Supabase URL, credentials, .env, project link or network access.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { SCHEMA_CONTRACT } from '../src/lib/schema-contract';
import { assertDatabaseTypes, assertDisposableContainer, localDockerHost, migrationPsqlArgs, TEST_IMAGE, TEST_LABEL } from './database-contract';
import type { Column } from './database-contract';
import { runG10Concurrency } from './g10-concurrency';
import { runE02BConcurrency } from './e02-b-concurrency';
import { runE02RemainderCatchup } from './e02-remainder-catchup';
import { runE02RemainderSharedSeat } from './e02-remainder-shared-seat';
import { runE02Rollover } from './e02-rollover';
import { runE02AssignCarried } from './e02-assign-carried';
import { runE02CreditSafeSwaps } from './e02-credit-safe-swaps';
import { runE02SupplySimulation } from './e02-supply-simulation';
import { runE02CatalogConversionDbTest } from './e02-catalog-conversion-db-test';
import { runCatalogImportDbTest } from './catalog-import-db-test';
import { runE02VersionCapacityDbTest } from './e02-version-capacity-db-test';
import { runG13A1Concurrency } from './g13-a1-concurrency';
import { runG13A2Concurrency } from './g13-a2-concurrency';
import { runE04RevealConcurrency } from './e04-reveal-concurrency';
import { runE06B2ActivityMaintenanceDb } from './e06-b2-activity-maintenance-db';
import { runE09A4BackfillConcurrency } from './e09-a4-backfill-concurrency';
import { runE09B4CampaignConcurrency } from './e09-b4-campaign-concurrency';
import { runE09B5SelectionConcurrency } from './e09-b5-selection-concurrency';
import { runE09B6FulfillmentConcurrency } from './e09-b6-fulfillment-concurrency';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const host = localDockerHost(process.env.G1_DOCKER_HOST ??
  (process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock'));
const desktopDocker = path.join(process.env.LOCALAPPDATA ?? '', 'Programs/DockerDesktop/resources/bin/docker.exe');
const docker = process.env.G1_DOCKER_BIN ?? (process.platform === 'win32' && existsSync(desktopDocker) ? desktopDocker : 'docker');
const name = `wanderbite-g1-test-${randomUUID()}`;
let id = '';
let started = false;

function run(args: string[], input?: string) {
  const result = spawnSync(docker, ['--host', host, ...args], {
    cwd: root, input, encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Docker ${args[0]} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}
function sqlLiteral(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Shared with vitest via supabase/tests/fixtures/activity-note-sentence-counts.json. */
function activityNoteSentenceFixtureSql() {
  const cases = JSON.parse(readFileSync(
    path.join(root, 'supabase/tests/fixtures/activity-note-sentence-counts.json'),
    'utf8',
  )) as { body: string; count: number }[];
  if (!cases.every((row) => typeof row.body === 'string' && Number.isInteger(row.count))) {
    throw new Error('activity note sentence fixture is not countable');
  }
  const values = cases
    .map((row) => `(${sqlLiteral(row.body)}, ${Number(row.count)})`)
    .join(',\n');
  return `create temp table activity_note_sentence_cases (body text, expected integer);\ninsert into activity_note_sentence_cases (body, expected) values\n${values};\n`;
}

function sql(query: string, user = 'postgres') {
  return run(['exec', '-i', id, 'psql', '-X', '-U', user, '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-Atq'], query);
}
function migrate(query: string) {
  return run(['exec', '-i', id, 'psql', ...migrationPsqlArgs()], query);
}
function inspectOwned() {
  const inspected = JSON.parse(run(['inspect', id]))[0];
  assertDisposableContainer(inspected, id, name);
  return inspected;
}

async function main() {
  assert.equal(process.argv.length, 2, 'No target URL or other arguments accepted');
  run(['image', 'inspect', TEST_IMAGE]); // Never downloads an image implicitly.
  const password = randomUUID(); // Synthetic, confined to this disposable database.
  id = run(['create', '--pull=never', '--name', name, '--label', `${TEST_LABEL}=${name}`,
    '--rm', '--network=none', '--memory=1g', '--cpus=2',
    '--tmpfs', '/var/lib/postgresql/data:rw',
    '--env', `POSTGRES_PASSWORD=${password}`, '--env', `PGPASSWORD=${password}`, TEST_IMAGE]);
  assert.match(id, /^[0-9a-f]{64}$/);
  inspectOwned();
  run(['start', id]);
  started = true;
  process.stdout.write(`Started disposable database ${name}; no published ports or network.\n`);
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    const state = inspectOwned().State;
    assert.ok(state.Running, 'Database stopped during startup');
    // TCP inside the isolated container only: the bootstrap temporary server uses a Unix socket.
    try {
      run(['exec', id, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-Atqc', 'select 1']);
      ready = true;
      break;
    } catch { await delay(1000); }
  }
  assert.ok(ready, 'Database failed to become ready within 60 seconds');
  sql(readFileSync(path.join(root, 'supabase/tests/platform-prerequisites.sql'), 'utf8'), 'supabase_admin');
  const migrations = readdirSync(path.join(root, 'supabase/migrations')).filter(n => n.endsWith('.sql')).sort();
  assert.ok(migrations.length > 0);
  const versions = migrations.map(n => n.split('_')[0]);
  assert.equal(new Set(versions).size, versions.length, 'Duplicate migration versions');
  for (const file of migrations) {
    const migration = readFileSync(path.join(root, 'supabase/migrations', file), 'utf8');
    // Keep SQL intact: psql understands dollar-quoted functions; no regex splitting.
    migrate(migration);
    process.stdout.write(`Applied ${file}\n`);
  }
  const columns: Column[] = JSON.parse(sql(`select json_agg(c) from (
    select table_name,column_name,udt_name,is_nullable,column_default,is_identity,is_generated
    from information_schema.columns where table_schema='public'
  ) c;`));
  assertDatabaseTypes(readFileSync(path.join(root, 'src/types/database.types.ts'), 'utf8'), columns, SCHEMA_CONTRACT);
  process.stdout.write(`PASS: ${migrations.length} migrations; ${Object.keys(SCHEMA_CONTRACT).length} table Row/Insert/Update contracts.\n`);
  assert.equal(sql('select public.credit_floor_cents();'), '1000', 'credit_floor_cents parity');
  process.stdout.write('PASS: credit_floor_cents() = 1000.\n');
  const haikuQuote = sql(`
    select public.ai_quote_max_cost(
      'claude-haiku-4-5-20251001',
      (select price_version_id from public.ai_current_versions()),
      'anthropic',
      '{"input":1000,"output":300}'::jsonb
    );
  `);
  const haikuQuoteAmount = Number(haikuQuote);
  assert.ok(Number.isFinite(haikuQuoteAmount) && haikuQuoteAmount > 0, `haiku quote was ${haikuQuote}`);
  process.stdout.write(`PASS: current price version quotes claude-haiku-4-5-20251001 input/output at ${haikuQuoteAmount} microdollars.\n`);
  const haiku55Quote = sql(`
    select public.ai_quote_max_cost(
      'claude-haiku-5-5',
      (select price_version_id from public.ai_current_versions()),
      'anthropic',
      '{"input":1000,"output":300}'::jsonb
    );
  `);
  assert.equal(haiku55Quote, '250', `claude-haiku-5-5 quote was ${haiku55Quote}`);
  process.stdout.write('PASS: current price version quotes claude-haiku-5-5 input/output at 250 microdollars.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g1-acceptance.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g1-rls.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g2-rls.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g3-rls.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g6-verify.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/redemption-code-ttl.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: redemption code cap, reissue, and verified refusal.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/bite-notes-public-verified.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: public bite notes require a verified redemption.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g8-rls.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g13-c-grants.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g9-ledger.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g15-email.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g17-a-attestation.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g17-e-cron-lease.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: G17-E cron lease privileges, finalize, resume, and period boundary.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g10-challenge-tx.sql'), 'utf8')) + '\n');
  await runG10Concurrency({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: G10 two-session generate/swap/issue overlap.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e01-offer-versions.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E01 offer versions, publish-time credit floor, grants, and audit.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e02-capacity-binding.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e02-b-credits.sql'), 'utf8')) + '\n');
  await runE02BConcurrency({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E02-B credit issue, link overlap, and last seat.\n');
  await runE02RemainderCatchup({ sql });
  process.stdout.write('PASS: E02 catch-up worker missed 1st, later activation, and second day.\n');
  await runE02RemainderSharedSeat({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E02 shared last seat between legacy generate and credit link.\n');
  await runE02Rollover({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E02 rollover worker carry, second day, and overflow alert.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e02-assign-carried-credit.sql'), 'utf8')) + '\n');
  await runE02AssignCarried({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E02 carried assignment overlap and last seat.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e04-reveal.sql'), 'utf8')) + '\n');
  await runE04RevealConcurrency({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E04 reveal RLS, atomic commit, retry, and generator race.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e05-recipes.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E05 recipe constraints, published read, owner saves, and no side-effect writes.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e05-content-pipeline.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E05-B2 content pipeline RLS, version history, and saved recipe resolution.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e06-activities.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E06 activities constraints, grants, and active non-expired reads.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e06-activity-notes.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E06 activity notes, wider categories, and one approved note per restaurant.\n');
  process.stdout.write(sql(activityNoteSentenceFixtureSql() + readFileSync(path.join(root, 'supabase/tests/e06-activity-note-followup.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E06 note sentence counts, atomic approve, and 31-day pause.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e06-briefings.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E06 briefing constraints, grants, and active-only reads.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e06-b1-activity-pipeline.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E06-B1 activity subject, grants, draft fact, and dated expiry.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e06-b3-activity-review.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E06-B3 activity review grants, summary versions, and hours note history.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e06-b4-briefing-updates.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E06-B4 briefing kind, subject, grants, paused drafts, conflict, and rollback history.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e06-b5-draft-summaries.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E06-B5 change summaries and pending-draft dedup.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e07-arrival-sessions.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E07-A2 arrival session grants, idempotency, one open session, and quote supersede.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e07-a3-member-check-in.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E07-A3 member check-in creator check, grants, and idempotent member insert.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e07-c2-settlement.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E07-C2 redemption settlement write, replay, quote uniqueness, and verify stays unsettled.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e07-d1-visit-problems.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E07-D1 visit problem ownership, one open case, review audit, and no visit correction.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e07-d2-visit-problem-corrections.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E07-D2 savings correction, one make-up opportunity, and the original visit stays put.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e09-a2-progression-ledger.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E09-A2 progression ledger idempotency, quarter boundary, and member read.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e09-a4-progression-backfill.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E09-A4 backfill counts, cutoff, dry run, recovery, and frozen milestones.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e09-b16-drawing-entry-start.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E09-B16 live drawing entries start on 2027-01-01 America/Chicago.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e09-b3-drawing-campaigns.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E09-B3 drawing campaigns, budget, sample and live rules, and service_role grants.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e09-b4-drawing-campaign-lifecycle.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E09-B4 campaign lifecycle, sample-only activation, and the edit lock.\n');
  await runE09B4CampaignConcurrency({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E09-B4 one open campaign per quarter and direct activation does not commit.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e09-b5-drawing-selection.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E09-B5 simulated selection, one prize per member, and the audit lock.\n');
  await runE09B5SelectionConcurrency({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E09-B5 one selection row when two draws race.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e09-b6-drawing-fulfillment.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E09-B6 sample fulfillment, status edges, and the append-only log.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e09-b12-drawing-fk-indexes.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E09-B12 drawing foreign-key covering indexes.\n');
  await runE09B6FulfillmentConcurrency({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E09-B6 one fulfillment change when two transitions race.\n');
  await runE09A4BackfillConcurrency({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E09-A4 backfill and record share the member lock.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e07-bill-receipts.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E07-B2 private bill-receipts bucket, proposal grants, and open-session scope.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e08-journal-reflections.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: E08-A2 journal reflection grants, ownership, checks, and unchanged bite_notes.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/site-problem-reports.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: site problem reports are service-role only; members and anon cannot read or change them.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g16-deletion.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: G16-A deletion request RLS, one open row, and user_id survives auth.users removal.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g16-b-scheduled-deletion.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: G16-B lock rule, conditional undo vs lock, RLS, and one open request.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g16-c-deletion-worker.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: G16-C claims, checkpoints, anonymized stub, and job row survival.\n');
  await runE06B2ActivityMaintenanceDb({ sql });
  process.stdout.write('PASS: E06-B2 cron-path expiry, cadence selection, and flag-off leaves activities untouched.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e02-credit-safe-swaps.sql'), 'utf8')) + '\n');
  await runE02CreditSafeSwaps({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: E02 credit-safe swap issuance overlap.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/e02-six-month-cohort.sql'), 'utf8')) + '\n');
  await runE02SupplySimulation({ sql });
  runE02CatalogConversionDbTest({ sql, root });
  process.stdout.write('PASS: E02 catalog conversion export and publication-validator parity.\n');
  runE02VersionCapacityDbTest({ sql });
  process.stdout.write('PASS: E02 version capacity buckets match reserve_version_buckets.\n');
  await runCatalogImportDbTest({ sql, root });
  process.stdout.write('PASS: catalog import plan, apply, test offers, withdraw, and supply snapshot.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g13-a1-rls.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g13-a1-budget.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/haiku-5-5-price.sql'), 'utf8')) + '\n');
  process.stdout.write('PASS: claude-haiku-5-5 rate row quotes, reserves, and a missing model fails closed.\n');
  await runG13A1Concurrency({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: G13-A1 last-cent reserve and single dispatch owner.\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g13-a2-rls.sql'), 'utf8')) + '\n');
  process.stdout.write(sql(readFileSync(path.join(root, 'supabase/tests/g13-a2-metering.sql'), 'utf8')) + '\n');
  await runG13A2Concurrency({ docker, host, containerId: id, sql });
  process.stdout.write('PASS: G13-A2 transfer waits on in-flight request rows.\n');
  // Exercise the exact migrations on populated pre-fix shapes, then roll back.
  const slug = readFileSync(path.join(root, 'supabase/migrations/20260902225901_markets_slug_required.sql'), 'utf8');
  const icons = readFileSync(path.join(root, 'supabase/migrations/20260902225902_badge_icon_glyphs.sql'), 'utf8');
  // Never strip transaction statements: test the actual migration as shipped.
  sql(`begin;
    alter table public.markets alter column slug drop not null;
    insert into public.markets (name,slug) values ('Legacy URL', 'keep-this-url');
    ${slug}
    ${slug}
    do $$ begin
      if not exists (select 1 from public.markets where slug='keep-this-url') then
        raise exception 'Existing URL was changed'; end if;
    end $$;
    update public.badges set icon='utensils' where id='first_bite';
    update public.badges set icon='custom-icon' where id='hat_trick';
    insert into auth.users (id) values ('30000000-0000-4000-8000-000000000001');
    insert into public.user_badges (user_id,badge_id,awarded_at)
      values ('30000000-0000-4000-8000-000000000001','first_bite','2000-01-01');
    ${icons}
    ${icons}
    do $$ begin
      if (select icon from public.badges where id='first_bite') <> '🍴' or
         (select icon from public.badges where id='hat_trick') <> 'custom-icon' then
        raise exception 'Icon upgrade or custom icon preservation failed'; end if;
      if not exists (select 1 from public.user_badges
          where user_id='30000000-0000-4000-8000-000000000001'
          and badge_id='first_bite' and awarded_at='2000-01-01'::timestamptz) then
        raise exception 'Existing badge award was changed'; end if;
    end $$;
    rollback;`);
  // Nonzero is expected here; a pre-existing NULL must fail, never get a made-up URL.
  assert.throws(() => sql(`begin;
    alter table public.markets alter column slug drop not null;
    insert into public.markets (name) values ('Missing legacy URL');
    ${slug}
    rollback;`), /contains null values/, 'NULL-slug migration must fail closed');
  assert.equal(sql(`select
    (select count(*) from auth.users) + (select count(*) from public.user_profiles) +
    (select count(*) from public.user_badges) + (select count(*) from public.cron_runs) +
    (select count(*) from public.markets);`), '0', 'All test fixtures must roll back');
  process.stdout.write('PASS: upgrade/reapply safety, existing URLs/custom icons preserved, NULL preflight, fixtures rolled back.\n');
  // Reproduce a failure AFTER DDL, like a failed CLI migration-history INSERT.
  sql(`create schema g1_transaction_probe;
    create table g1_transaction_probe.history (version text primary key);
    insert into g1_transaction_probe.history values ('duplicate');
    alter table public.markets alter column slug drop not null;`);
  assert.throws(() => migrate(`${slug}
    insert into g1_transaction_probe.history values ('duplicate');`), /duplicate key/);
  assert.equal(sql(`select attnotnull from pg_attribute
    where attrelid='public.markets'::regclass and attname='slug';`), 'f',
  'Failed history write must roll back the schema change too');
  assert.equal(sql('select count(*) from g1_transaction_probe.history;'), '1');
  migrate(`${slug}\ninsert into g1_transaction_probe.history values ('success');`);
  assert.equal(sql(`select attnotnull from pg_attribute
    where attrelid='public.markets'::regclass and attname='slug';`), 't');
  assert.equal(sql("select count(*) from g1_transaction_probe.history where version='success';"), '1');
  assert.equal(sql("select current_setting('lock_timeout') = '5s' or current_setting('statement_timeout') = '30s';"), 'f',
    'SET LOCAL limits must not leak to another session');
  process.stdout.write('PASS: failed history write rolls back DDL; successful DDL/history commit together.\n');
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}).finally(() => {
  if (!id) return;
  try {
    inspectOwned(); // Never stop/remove an existing project container or volume.
    if (started) run(['stop', '--time', '5', id]); // --rm releases only this run's tmpfs.
    else run(['rm', id]); // Empty, never-started container created by this process only.
    process.stdout.write('Disposed of this run\'s temporary database; existing databases were untouched.\n');
  } catch {
    process.stderr.write(`Cleanup could not be verified for ${name}; inspect it before stopping it manually.\n`);
    process.exitCode = 1;
  }
});
