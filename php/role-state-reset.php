<?php
/**
 * Night Shift per-role state reset, run by src/supervisor/roleStateReset.ts before the Hunter's
 * isolated confirmation reruns, with cwd = the role's appPath and its exact test-runner child env.
 *
 * Usage: php role-state-reset.php <appPath> <expectedDatabase> <expectedRedisDb>
 *
 * Refuses (touches nothing) unless the app resolves exactly the role's own database and Redis DB,
 * then runs `migrate:fresh --force` on that database and FLUSHDB on that Redis DB.
 * Prints one line "NIGHTSHIFT_RESET:<json>"; never the password.
 */

declare(strict_types=1);

require_once __DIR__ . '/lib/nightshift-bootstrap.php';

$appPath = $argv[1] ?? getcwd();
$expectedDatabase = $argv[2] ?? '';
$expectedRedisDb = $argv[3] ?? '';
$result = ['ok' => false];
$password = '';

try {
    $app = nightshift_boot_app($appPath);
    $targets = nightshift_assert_role_targets($app, $expectedDatabase, $expectedRedisDb);
    $password = (string) ($targets['settings']['password'] ?? '');
    $result['resolved_database'] = $targets['resolved_database'];
    $result['redis_db'] = $targets['redis_db'];

    $kernel = $app->make(Illuminate\Contracts\Console\Kernel::class);
    $exitCode = $kernel->call('migrate:fresh', ['--force' => true]);
    if ($exitCode !== 0) {
        throw new RuntimeException('migrate:fresh exited ' . $exitCode . ': ' . trim($kernel->output()));
    }
    $result['migrated'] = true;

    $app['redis']->connection()->flushdb();
    $result['flushed'] = true;
    $result['ok'] = true;
} catch (Throwable $error) {
    $result['error'] = nightshift_scrubbed_error($error, $password);
}

echo 'NIGHTSHIFT_RESET:' . json_encode($result) . PHP_EOL;
exit($result['ok'] ? 0 : 1);
